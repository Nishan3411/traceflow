package traceflow

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// OpenDB opens a database whose queries are traced. system is the
// OpenTelemetry name of the database, such as postgresql or sqlite, and name is
// the database name. Tracing happens at the driver level, so query builders and
// ORMs on top of database/sql are covered as well.
//
// The statement text is recorded; arguments never are. TraceFlow also strips
// literals that were written into the statement itself.
func OpenDB(driverName, dsn, system, name string) (*sql.DB, error) {
	db, err := sql.Open(driverName, dsn) // only to look the driver up
	if err != nil {
		return nil, err
	}
	d := db.Driver()
	db.Close()
	c := &connector{dsn: dsn, drv: d, attrs: []attribute.KeyValue{attribute.String("db.system.name", system), attribute.String("db.namespace", name)}}
	if dc, ok := d.(driver.DriverContext); ok {
		if c.inner, err = dc.OpenConnector(dsn); err != nil {
			return nil, err
		}
	}
	return sql.OpenDB(c), nil
}

type connector struct {
	dsn   string
	drv   driver.Driver
	inner driver.Connector
	attrs []attribute.KeyValue
}

func (c *connector) Driver() driver.Driver { return c.drv }

func (c *connector) Close() error {
	if cl, ok := c.inner.(io.Closer); ok {
		return cl.Close()
	}
	return nil
}

func (c *connector) Connect(ctx context.Context) (driver.Conn, error) {
	var cn driver.Conn
	var err error
	if c.inner != nil {
		cn, err = c.inner.Connect(ctx)
	} else {
		cn, err = c.drv.Open(c.dsn)
	}
	if err != nil {
		return nil, err
	}
	return &conn{cn, c.attrs}, nil
}

// query runs f inside a client span. driver.ErrSkip means "use another path"
// and is not a query, so its span is dropped.
func query(ctx context.Context, attrs []attribute.KeyValue, text string, f func(context.Context) error) error {
	if !trace.SpanFromContext(ctx).SpanContext().IsValid() {
		return f(ctx) // work outside any request, such as a connection check
	}
	start := trace.WithAttributes(append([]attribute.KeyValue{attribute.String("db.query.text", text)}, attrs...)...)
	c, span := tracer().Start(ctx, "sql.query", trace.WithSpanKind(trace.SpanKindClient), start)
	err := f(c)
	if errors.Is(err, driver.ErrSkip) {
		return err // never ended, therefore never exported
	}
	if err != nil {
		span.SetStatus(codes.Error, err.Error())
	}
	span.End()
	return err
}

type conn struct {
	driver.Conn
	attrs []attribute.KeyValue
}

func (c *conn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (rows driver.Rows, err error) {
	qc, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	err = query(ctx, c.attrs, q, func(ctx context.Context) (err error) { rows, err = qc.QueryContext(ctx, q, args); return })
	return rows, err
}

func (c *conn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (res driver.Result, err error) {
	ec, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	err = query(ctx, c.attrs, q, func(ctx context.Context) (err error) { res, err = ec.ExecContext(ctx, q, args); return })
	return res, err
}

func (c *conn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	var st driver.Stmt
	var err error
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		st, err = pc.PrepareContext(ctx, q)
	} else {
		st, err = c.Conn.Prepare(q)
	}
	if err != nil {
		return nil, err
	}
	return &stmt{st, q, c.attrs}, nil
}

func (c *conn) Prepare(q string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), q)
}

func (c *conn) BeginTx(ctx context.Context, o driver.TxOptions) (driver.Tx, error) {
	if b, ok := c.Conn.(driver.ConnBeginTx); ok {
		return b.BeginTx(ctx, o)
	}
	if o.Isolation != 0 || o.ReadOnly {
		return nil, errors.New("driver does not support transaction options")
	}
	return c.Conn.Begin() //nolint:staticcheck // the only option such drivers offer
}

func (c *conn) Ping(ctx context.Context) error {
	if p, ok := c.Conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *conn) ResetSession(ctx context.Context) error {
	if r, ok := c.Conn.(driver.SessionResetter); ok {
		return r.ResetSession(ctx)
	}
	return nil
}

func (c *conn) IsValid() bool {
	if v, ok := c.Conn.(driver.Validator); ok {
		return v.IsValid()
	}
	return true
}

func (c *conn) CheckNamedValue(v *driver.NamedValue) error {
	if k, ok := c.Conn.(driver.NamedValueChecker); ok {
		return k.CheckNamedValue(v)
	}
	return driver.ErrSkip
}

type stmt struct {
	driver.Stmt
	text  string
	attrs []attribute.KeyValue
}

func positional(args []driver.NamedValue) ([]driver.Value, error) {
	out := make([]driver.Value, len(args))
	for i, a := range args {
		if a.Name != "" {
			return nil, errors.New("driver does not support named parameters")
		}
		out[i] = a.Value
	}
	return out, nil
}

func (s *stmt) QueryContext(ctx context.Context, args []driver.NamedValue) (rows driver.Rows, err error) {
	err = query(ctx, s.attrs, s.text, func(ctx context.Context) (err error) {
		if q, ok := s.Stmt.(driver.StmtQueryContext); ok {
			rows, err = q.QueryContext(ctx, args)
			return err
		}
		v, err := positional(args)
		if err != nil {
			return err
		}
		rows, err = s.Stmt.Query(v) //nolint:staticcheck // fallback for old drivers
		return err
	})
	return rows, err
}

func (s *stmt) ExecContext(ctx context.Context, args []driver.NamedValue) (res driver.Result, err error) {
	err = query(ctx, s.attrs, s.text, func(ctx context.Context) (err error) {
		if e, ok := s.Stmt.(driver.StmtExecContext); ok {
			res, err = e.ExecContext(ctx, args)
			return err
		}
		v, err := positional(args)
		if err != nil {
			return err
		}
		res, err = s.Stmt.Exec(v) //nolint:staticcheck // fallback for old drivers
		return err
	})
	return res, err
}

func (s *stmt) CheckNamedValue(v *driver.NamedValue) error {
	if k, ok := s.Stmt.(driver.NamedValueChecker); ok {
		return k.CheckNamedValue(v)
	}
	return driver.ErrSkip
}
