// Package otlp decodes OpenTelemetry protocol requests and converts them to
// the TraceFlow model. Protobuf and JSON bodies are both accepted, so any
// standard OpenTelemetry SDK or Collector can export to TraceFlow unmodified.
package otlp

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"mime"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const (
	ContentProtobuf = "application/x-protobuf"
	ContentJSON     = "application/json"
)

var ErrContentType = errors.New("content type must be application/x-protobuf or application/json")

// Unmarshal decodes an OTLP/HTTP body and returns the media type, which the
// response has to repeat.
func Unmarshal(contentType string, body []byte, into proto.Message) (string, error) {
	mt, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return "", ErrContentType
	}
	switch mt {
	case ContentProtobuf, "application/protobuf":
		return ContentProtobuf, proto.Unmarshal(body, into)
	case ContentJSON:
		return ContentJSON, protojson.UnmarshalOptions{DiscardUnknown: true}.Unmarshal(hexIDsToBase64(body), into)
	}
	return "", ErrContentType
}

func Marshal(mediaType string, m proto.Message) []byte {
	var b []byte
	if mediaType == ContentJSON {
		b, _ = protojson.Marshal(m)
	} else {
		b, _ = proto.Marshal(m)
	}
	return b
}

// hexIDsToBase64 bridges the one place where OTLP/JSON departs from the
// standard protobuf JSON mapping: trace and span IDs are hex and not base64.
// It scans the raw bytes and rewrites only string values whose object key is
// an ID field. A user attribute that happens to be called "traceId" appears in
// OTLP as {"key":"traceId", ...}, where the name is a value, so it is safe.
func hexIDsToBase64(in []byte) []byte {
	out := make([]byte, 0, len(in))
	isID := false // the last key names an ID field
	for i := 0; i < len(in); {
		if in[i] != '"' {
			out = append(out, in[i])
			i++
			continue
		}
		end := i + 1
		for end < len(in) && in[end] != '"' {
			if in[end] == '\\' {
				end++
			}
			end++
		}
		if end >= len(in) { // malformed: let protojson report it
			return append(out, in[i:]...)
		}
		str := in[i+1 : end]
		next := end + 1
		for next < len(in) && (in[next] == ' ' || in[next] == '\t' || in[next] == '\n' || in[next] == '\r') {
			next++
		}
		if next < len(in) && in[next] == ':' {
			switch string(str) {
			case "traceId", "spanId", "parentSpanId", "trace_id", "span_id", "parent_span_id":
				isID = true
			default:
				isID = false
			}
		} else if isID {
			isID = false
			if raw, err := hex.DecodeString(string(str)); err == nil {
				out = append(out, '"')
				out = base64.StdEncoding.AppendEncode(out, raw)
				out = append(out, '"')
				i = end + 1
				continue
			}
		}
		out = append(out, in[i:end+1]...)
		i = end + 1
	}
	return out
}
