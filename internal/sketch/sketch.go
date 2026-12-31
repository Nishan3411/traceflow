// Package sketch implements the mergeable quantile sketch behind every
// percentile TraceFlow reports.
//
// It is a log-bucketed histogram in the style of DDSketch (Masson, Rim and Lee,
// VLDB 2019): value v falls in bucket ceil(log_g(v)) with g = (1+a)/(1-a), so
// any reported quantile is within a relative error a of the exact value at that
// rank. Two properties matter here:
//
//   - merging is addition of bucket counts, so a one-hour p99 built from 10s
//     rollups equals the p99 of a sketch that saw every request. Averaging p99
//     values, the common shortcut, has no such guarantee;
//   - size depends on the range of the data and not on how many values it saw.
package sketch

import (
	"encoding/binary"
	"errors"
	"math"
	"slices"
)

// Alpha is the relative accuracy: a reported p99 of 200 ms is within 2 ms of
// the true value at that rank.
const Alpha = 0.01

// maxBuckets bounds memory. At 1% accuracy 2048 buckets span a value ratio
// above 10^17, so collapsing only happens for hostile input.
const maxBuckets = 2048

var (
	gamma    = (1 + Alpha) / (1 - Alpha)
	logGamma = math.Log(gamma)
)

type Sketch struct {
	zero   uint64 // values <= 0
	offset int32  // bucket index of counts[0]
	counts []uint64
	total  uint64
}

func New() *Sketch { return &Sketch{} }

func (s *Sketch) Count() uint64 { return s.total }

func (s *Sketch) Add(v float64) { s.AddN(v, 1) }

func (s *Sketch) AddN(v float64, n uint64) {
	if n == 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return
	}
	s.total += n
	if v <= 0 {
		s.zero += n
		return
	}
	s.addBucket(int32(math.Ceil(math.Log(v)/logGamma)), n)
}

func (s *Sketch) addBucket(idx int32, n uint64) {
	if len(s.counts) == 0 {
		s.offset = idx
		s.counts = append(s.counts, n)
		return
	}
	switch last := s.offset + int32(len(s.counts)) - 1; {
	case idx < s.offset:
		grow := int(s.offset - idx)
		if len(s.counts)+grow > maxBuckets { // collapse into the lowest bucket
			s.counts[0] += n
			return
		}
		s.counts = slices.Insert(s.counts, 0, make([]uint64, grow)...)
		s.offset = idx
	case idx > last:
		s.counts = append(s.counts, make([]uint64, idx-last)...)
		if over := len(s.counts) - maxBuckets; over > 0 { // keep the high tail exact
			var low uint64
			for _, c := range s.counts[:over+1] {
				low += c
			}
			s.counts = slices.Clone(s.counts[over:])
			s.counts[0] = low
			s.offset += int32(over)
		}
	}
	s.counts[idx-s.offset] += n
}

// Merge adds o into s. o is not modified.
func (s *Sketch) Merge(o *Sketch) {
	if o == nil {
		return
	}
	s.zero += o.zero
	s.total += o.total
	// Highest bucket first, so the slice is allocated at most twice.
	for i := len(o.counts) - 1; i >= 0; i-- {
		if c := o.counts[i]; c > 0 {
			s.addBucket(o.offset+int32(i), c)
		}
	}
}

// Quantile returns the value at rank ceil(q*n), the nearest-rank definition.
// It returns 0 for an empty sketch; callers must check Count.
func (s *Sketch) Quantile(q float64) float64 {
	if s.total == 0 {
		return 0
	}
	rank := uint64(math.Ceil(min(max(q, 0), 1) * float64(s.total)))
	rank = max(rank, 1)
	seen := s.zero
	if rank <= seen {
		return 0
	}
	for i, c := range s.counts {
		if seen += c; rank <= seen {
			// The midpoint that equalises relative error at both bucket edges.
			return 2 * math.Exp(float64(s.offset+int32(i))*logGamma) / (gamma + 1)
		}
	}
	return 0
}

// Buckets lists the filled buckets in ascending order: a value within Alpha of
// everything in the bucket, and how many values fell into it.
func (s *Sketch) Buckets() [][2]float64 {
	var out [][2]float64
	if s.zero > 0 {
		out = append(out, [2]float64{0, float64(s.zero)})
	}
	for i, c := range s.counts {
		if c > 0 {
			out = append(out, [2]float64{2 * math.Exp(float64(s.offset+int32(i))*logGamma) / (gamma + 1), float64(c)})
		}
	}
	return out
}

const encodingVersion = 1

// Encode returns a varint form: version, zero, offset, then the counts.
func (s *Sketch) Encode() []byte {
	b := make([]byte, 0, 16+len(s.counts)*2)
	b = append(b, encodingVersion)
	b = binary.AppendUvarint(b, s.zero)
	b = binary.AppendVarint(b, int64(s.offset))
	b = binary.AppendUvarint(b, uint64(len(s.counts)))
	// Runs of empty buckets are common: a zero is followed by its run length.
	for i := 0; i < len(s.counts); {
		if s.counts[i] != 0 {
			b = binary.AppendUvarint(b, s.counts[i])
			i++
			continue
		}
		run := i
		for run < len(s.counts) && s.counts[run] == 0 {
			run++
		}
		b = append(b, 0)
		b = binary.AppendUvarint(b, uint64(run-i))
		i = run
	}
	return b
}

var ErrCorrupt = errors.New("sketch: corrupt encoding")

func Decode(b []byte) (*Sketch, error) {
	if len(b) == 0 || b[0] != encodingVersion {
		return nil, ErrCorrupt
	}
	b = b[1:]
	u := func() (uint64, bool) {
		v, n := binary.Uvarint(b)
		if n <= 0 {
			return 0, false
		}
		b = b[n:]
		return v, true
	}
	s := New()
	var ok bool
	if s.zero, ok = u(); !ok {
		return nil, ErrCorrupt
	}
	off, n := binary.Varint(b)
	if n <= 0 || off < math.MinInt32 || off > math.MaxInt32 {
		return nil, ErrCorrupt
	}
	b = b[n:]
	s.offset = int32(off)
	size, ok := u()
	if !ok || size > maxBuckets {
		return nil, ErrCorrupt
	}
	s.counts = make([]uint64, size)
	s.total = s.zero
	for i := uint64(0); i < size; {
		c, ok := u()
		if !ok {
			return nil, ErrCorrupt
		}
		if c != 0 {
			s.counts[i] = c
			s.total += c
			i++
			continue
		}
		run, ok := u()
		if !ok || run == 0 || run > size-i {
			return nil, ErrCorrupt
		}
		i += run
	}
	return s, nil
}
