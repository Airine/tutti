package executionbackend

import (
	"errors"
	"testing"
)

func TestPTYSizePortableDimensionBounds(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		size  PTYSize
		valid bool
	}{
		{name: "minimum", size: PTYSize{Cols: 1, Rows: 1}, valid: true},
		{name: "maximum", size: PTYSize{Cols: MaxPTYDimension, Rows: MaxPTYDimension}, valid: true},
		{name: "zero columns", size: PTYSize{Cols: 0, Rows: 1}},
		{name: "negative columns", size: PTYSize{Cols: -1, Rows: 1}},
		{name: "columns above maximum", size: PTYSize{Cols: MaxPTYDimension + 1, Rows: 1}},
		{name: "zero rows", size: PTYSize{Cols: 1, Rows: 0}},
		{name: "negative rows", size: PTYSize{Cols: 1, Rows: -1}},
		{name: "rows above maximum", size: PTYSize{Cols: 1, Rows: MaxPTYDimension + 1}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()

			if got := test.size.Valid(); got != test.valid {
				t.Fatalf("PTYSize.Valid() = %t, want %t for %#v", got, test.valid, test.size)
			}
			request := PTYStartRequest{
				ScopeID:          "assignment-1",
				RuntimeSessionID: "terminal-1",
				Size:             test.size,
			}
			err := request.Validate()
			if test.valid {
				if err != nil {
					t.Fatalf("PTYStartRequest.Validate() error = %v", err)
				}
				return
			}
			if !errors.Is(err, ErrPTYSizeInvalid) {
				t.Fatalf("PTYStartRequest.Validate() error = %v, want %v", err, ErrPTYSizeInvalid)
			}
		})
	}
}
