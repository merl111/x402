// wireschema prints a JSON Schema for every exported Go struct that carries
// json tags, in the packages matching the given patterns of the module in the
// current directory. Output: {"<import path>.<Type>": <schema>, ...}
//
//	cd <module dir> && wireschema ./...
package main

import (
	"encoding/json"
	"fmt"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	"golang.org/x/tools/go/packages"
)

func main() {
	patterns := os.Args[1:]
	if len(patterns) == 0 {
		patterns = []string{"./..."}
	}
	cfg := &packages.Config{Mode: packages.NeedName | packages.NeedTypes | packages.NeedTypesInfo | packages.NeedSyntax, Tests: false}
	cwd, _ := os.Getwd()
	pkgs, err := packages.Load(cfg, patterns...)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	out := map[string]any{}
	errs := map[string]string{}
	for _, p := range pkgs {
		if strings.Contains(p.PkgPath, "/internal") || strings.HasSuffix(p.PkgPath, ".test") {
			continue
		}
		if len(p.Errors) > 0 {
			errs[p.PkgPath] = p.Errors[0].Error()
		}
		if p.Types == nil {
			continue
		}
		scope := p.Types.Scope()
		names := scope.Names()
		sort.Strings(names)
		for _, n := range names {
			tn, ok := scope.Lookup(n).(*types.TypeName)
			if !ok || !tn.Exported() || tn.IsAlias() {
				continue
			}
			named, ok := tn.Type().(*types.Named)
			if !ok || named.TypeParams().Len() > 0 {
				continue
			}
			st, ok := named.Underlying().(*types.Struct)
			if !ok || !hasJSONTags(st) || customJSON(named) {
				continue
			}
			c := &conv{seen: map[*types.Named]bool{named: true}, fset: p.Fset, cwd: cwd}
			s := c.object(st, 0)
			c.mark(s, tn.Pos())
			out[p.PkgPath+"."+n] = s
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(map[string]any{"schemas": out, "errors": errs})
}

func hasJSONTags(st *types.Struct) bool {
	for i := 0; i < st.NumFields(); i++ {
		if _, ok := reflect.StructTag(st.Tag(i)).Lookup("json"); ok {
			return true
		}
	}
	return false
}

// customJSON: the type controls its own encoding, so its fields say nothing about the wire.
// UnmarshalJSON alone is not enough: x402 uses it for validation on top of the field layout.
func customJSON(t types.Type) bool {
	for _, tt := range []types.Type{t, types.NewPointer(t)} {
		ms := types.NewMethodSet(tt)
		for i := 0; i < ms.Len(); i++ {
			switch ms.At(i).Obj().Name() {
			case "MarshalJSON", "MarshalText":
				return true
			}
		}
	}
	return false
}

type conv struct {
	seen map[*types.Named]bool
	fset *token.FileSet
	cwd  string
}

// mark attaches "x-source": {file, line} (relative to the module dir) to a schema node.
func (c *conv) mark(s map[string]any, pos token.Pos) {
	if c.fset == nil || !pos.IsValid() {
		return
	}
	p := c.fset.Position(pos)
	if p.Filename == "" {
		return
	}
	rel, err := filepath.Rel(c.cwd, p.Filename)
	if err != nil || strings.HasPrefix(rel, "..") {
		return
	}
	s["x-source"] = map[string]any{"file": filepath.ToSlash(rel), "line": p.Line}
}

const maxDepth = 8

func (c *conv) object(st *types.Struct, depth int) map[string]any {
	props := map[string]any{}
	var required []string
	c.fields(st, depth, props, &required)
	s := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		sort.Strings(required)
		s["required"] = required
	}
	return s
}

func (c *conv) fields(st *types.Struct, depth int, props map[string]any, required *[]string) {
	for i := 0; i < st.NumFields(); i++ {
		f := st.Field(i)
		tag, hasTag := reflect.StructTag(st.Tag(i)).Lookup("json")
		parts := strings.Split(tag, ",")
		if parts[0] == "-" && len(parts) == 1 {
			continue
		}
		if f.Embedded() && (!hasTag || parts[0] == "") {
			t := f.Type()
			if p, ok := t.(*types.Pointer); ok {
				t = p.Elem()
			}
			if es, ok := t.Underlying().(*types.Struct); ok {
				c.fields(es, depth, props, required)
				continue
			}
		}
		if !f.Exported() {
			continue
		}
		name := f.Name()
		if parts[0] != "" {
			name = parts[0]
		}
		optional := false
		for _, o := range parts[1:] {
			if o == "omitempty" || o == "omitzero" {
				optional = true
			}
		}
		fs := c.schema(f.Type(), depth+1)
		// Copy before marking: schema() may return a shared node for a nested type.
		m := map[string]any{}
		for k, v := range fs {
			m[k] = v
		}
		c.mark(m, f.Pos())
		props[name] = m
		if !optional {
			*required = append(*required, name)
		}
	}
}

func (c *conv) schema(t types.Type, depth int) map[string]any {
	if depth > maxDepth {
		return map[string]any{}
	}
	switch tt := t.(type) {
	case *types.Pointer:
		return c.schema(tt.Elem(), depth)
	case *types.Named:
		full := tt.Obj().Name()
		if tt.Obj().Pkg() != nil {
			full = tt.Obj().Pkg().Path() + "." + full
		}
		switch full {
		case "time.Time":
			return map[string]any{"type": "string", "format": "date-time"}
		case "encoding/json.RawMessage", "math/big.Int", "math/big.Float":
			return map[string]any{}
		}
		if customJSON(tt) {
			return map[string]any{}
		}
		if st, ok := tt.Underlying().(*types.Struct); ok {
			if c.seen[tt] {
				return map[string]any{}
			}
			c.seen[tt] = true
			defer delete(c.seen, tt)
			o := c.object(st, depth)
			c.mark(o, tt.Obj().Pos())
			return o
		}
		return c.schema(tt.Underlying(), depth)
	case *types.Alias:
		return c.schema(types.Unalias(tt), depth)
	case *types.Basic:
		switch {
		case tt.Info()&types.IsString != 0:
			return map[string]any{"type": "string"}
		case tt.Info()&types.IsBoolean != 0:
			return map[string]any{"type": "boolean"}
		case tt.Info()&types.IsInteger != 0:
			return map[string]any{"type": "integer"}
		case tt.Info()&types.IsFloat != 0:
			return map[string]any{"type": "number"}
		}
		return map[string]any{}
	case *types.Slice:
		if b, ok := tt.Elem().(*types.Basic); ok && b.Kind() == types.Byte {
			return map[string]any{"type": "string", "contentEncoding": "base64"}
		}
		return map[string]any{"type": "array", "items": c.schema(tt.Elem(), depth+1)}
	case *types.Array:
		return map[string]any{"type": "array", "items": c.schema(tt.Elem(), depth+1)}
	case *types.Map:
		return map[string]any{"type": "object", "additionalProperties": c.schema(tt.Elem(), depth+1)}
	case *types.Struct:
		return c.object(tt, depth)
	}
	return map[string]any{} // interface{}, any, func…
}
