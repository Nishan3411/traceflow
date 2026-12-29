// Package tracetree turns the flat, possibly incomplete set of spans in a
// trace into a tree and answers the two questions behind the waterfall view:
// where did each span spend its own time, and which work determined how long
// the request took.
package tracetree

import (
	"cmp"
	"slices"

	"github.com/Nishan3411/traceflow/internal/model"
)

type Node struct {
	Span     *model.Span
	Parent   *Node
	Children []*Node
	Depth    int

	// Start and End are the span bounds after clock-skew correction. The
	// stored span is never altered.
	Start, End int64
	SkewNS     int64 // shift applied to this span and its subtree

	SelfNS     int64 // duration not covered by any child
	CriticalNS int64 // time this span itself contributes to the critical path
	Orphan     bool  // its parent was never received
}

// Segment is a stretch of the critical path during which Node was the span
// the request was waiting on.
type Segment struct {
	Node       *Node
	Start, End int64
}

type Tree struct {
	Roots    []*Node // the first is the main root; others are orphans
	Nodes    []*Node // depth-first order, children by start time
	Critical []Segment
	byID     map[model.SpanID]*Node
}

func (t *Tree) Root() *Node {
	if len(t.Roots) == 0 {
		return nil
	}
	return t.Roots[0]
}

func (t *Tree) Node(id model.SpanID) *Node { return t.byID[id] }

// Build links spans by parent ID, corrects clock skew, and computes self time
// for every span and the critical path of the main root. Duplicate span IDs
// keep the first occurrence. Parent cycles, which a buggy client can produce,
// are broken by promoting one member to a root.
func Build(spans []*model.Span) *Tree {
	t := &Tree{byID: make(map[model.SpanID]*Node, len(spans))}
	all := make([]*Node, 0, len(spans))
	for _, s := range spans {
		if _, dup := t.byID[s.SpanID]; dup {
			continue
		}
		n := &Node{Span: s, Start: s.StartNS, End: s.EndNS()}
		t.byID[s.SpanID] = n
		all = append(all, n)
	}
	for _, n := range all {
		p := t.byID[n.Span.ParentID]
		switch {
		case n.Span.ParentID.IsZero():
			t.Roots = append(t.Roots, n)
		case p == nil:
			n.Orphan = true
			t.Roots = append(t.Roots, n)
		case createsCycle(p, n):
			n.Orphan = true
			t.Roots = append(t.Roots, n)
		default:
			n.Parent = p
			p.Children = append(p.Children, n)
		}
	}
	slices.SortStableFunc(t.Roots, func(a, b *Node) int {
		if a.Orphan != b.Orphan { // a real root always wins
			if a.Orphan {
				return 1
			}
			return -1
		}
		return cmp.Compare(b.End-b.Start, a.End-a.Start)
	})
	for _, r := range t.Roots {
		t.prepare(r)
	}
	if r := t.Root(); r != nil {
		t.Critical = CriticalPath(r)
		for _, s := range t.Critical {
			s.Node.CriticalNS += s.End - s.Start
		}
	}
	return t
}

func createsCycle(parent, child *Node) bool {
	for p := parent; p != nil; p = p.Parent {
		if p == child {
			return true
		}
	}
	return false
}

// prepare walks one subtree with an explicit stack, because a trace may be a
// chain of many thousands of spans.
func (t *Tree) prepare(root *Node) {
	first := len(t.Nodes)
	stack := []*Node{root}
	for len(stack) > 0 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if n.Parent != nil {
			n.Depth = n.Parent.Depth + 1
			correctSkew(n)
		}
		t.Nodes = append(t.Nodes, n)
		// Children inherit the shift of their parent: they share its clock,
		// or were timed relative to it.
		for _, c := range n.Children {
			c.SkewNS = n.SkewNS
			c.Start += n.SkewNS
			c.End += n.SkewNS
		}
		slices.SortStableFunc(n.Children, func(a, b *Node) int { return cmp.Compare(a.Start, b.Start) })
		for i := len(n.Children) - 1; i >= 0; i-- {
			stack = append(stack, n.Children[i])
		}
	}
	for _, n := range t.Nodes[first:] {
		n.SelfNS = selfTime(n)
	}
}

// correctSkew applies Jaeger's rule: when a child in another process lies
// outside its parent, the clocks disagree, so centre the child in the parent
// (equal network time each way). Spans of one service share a clock, and
// messaging consumers legitimately start after the producer ends, so neither
// is touched.
func correctSkew(n *Node) {
	p := n.Parent
	if n.Span.Kind != model.KindServer || n.Span.Service == p.Span.Service && n.Span.Host == p.Span.Host {
		return
	}
	childDur, parentDur := n.End-n.Start, p.End-p.Start
	if childDur > parentDur || n.Start >= p.Start && n.End <= p.End {
		return
	}
	shift := p.Start + (parentDur-childDur)/2 - n.Start
	n.Start += shift
	n.End += shift
	n.SkewNS += shift
}

// selfTime is the span duration minus the union of its children, clipped to
// the span. Using the union means parallel children are not subtracted twice.
func selfTime(n *Node) int64 {
	self := n.End - n.Start
	covered := n.Start
	for _, c := range n.Children { // sorted by start
		s, e := max(c.Start, covered), min(c.End, n.End)
		if e > s {
			self -= e - s
			covered = e
		}
	}
	return self
}

// clockSlack is how far a child may seem to run into the sibling that followed
// it and still count as finished first. SDKs take the start of a span from the
// wall clock and its length from the monotonic clock. The two drift apart while
// the operating system disciplines the wall clock, by up to 500 parts per
// million, so a 7.5 s call can seem to end microseconds after the next one
// began. Without slack all 7.5 s would be charged to the parent.
func clockSlack(c *Node) int64 {
	d := c.End - c.Start
	return min(d/10, 100_000+d/1000)
}

// CriticalPath walks backwards from the end of the root. At each instant the
// span being waited on is the child that finished last before that instant; the
// time between that child's end and the instant belongs to the parent itself.
//
// A child that ends after its parent is clipped to it, which absorbs the
// microseconds by which two processes disagree. Message consumers are the
// exception: they are detached by design and never hold up the producer.
//
// Consecutive children need the same care, see clockSlack.
//
// The segments partition the root exactly: they never overlap, leave no gap,
// and their lengths sum to the root duration. Root-cause ranking relies on it.
func CriticalPath(root *Node) []Segment {
	type frame struct {
		n      *Node
		lo, hi int64 // window of this span that is still to be explained
		tail   bool  // no child accepted yet, so hi is still the end of n
		i      int   // next child to consider, latest end first
		kids   []*Node
	}
	var segs []Segment
	emit := func(n *Node, lo, hi int64) {
		if hi > lo {
			segs = append(segs, Segment{n, lo, hi})
		}
	}
	open := func(n *Node, lo, hi int64) frame {
		kids := slices.Clone(n.Children)
		slices.SortStableFunc(kids, func(a, b *Node) int { return cmp.Compare(b.End, a.End) })
		return frame{n: n, lo: lo, hi: hi, tail: true, kids: kids}
	}
	stack := []frame{open(root, root.Start, root.End)}
	for len(stack) > 0 {
		f := &stack[len(stack)-1]
		if f.i >= len(f.kids) || f.hi <= f.lo {
			emit(f.n, f.lo, f.hi)
			stack = stack[:len(stack)-1]
			continue
		}
		c := f.kids[f.i]
		f.i++
		if c.Start >= f.hi || c.End <= f.lo || c.Span.Kind == model.KindConsumer {
			continue
		}
		end := c.End
		if end > f.hi {
			if !f.tail && end-f.hi > clockSlack(c) {
				// Still running when a later sibling started, so the parent
				// was not waiting for it: they ran in parallel.
				continue
			}
			end = f.hi
		}
		emit(f.n, end, f.hi)
		lo := max(c.Start, f.lo)
		f.hi, f.tail = lo, false
		stack = append(stack, open(c, lo, end))
	}
	slices.Reverse(segs)
	return segs
}
