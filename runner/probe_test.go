package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestNormalizeProvidesCleansDedupesSortsAndCaps(t *testing.T) {
	got := normalizeProvides([]string{
		" Git ", "GIT", "Jenkins", "deploy_1", "x.y", "bad name", "a/b", strings.Repeat("a", 33), "", "  ",
	})
	want := []string{"deploy_1", "git", "jenkins", "x.y"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("normalizeProvides() = %#v, want %#v", got, want)
	}
}

func TestNormalizeProvidesEmptyReturnsNonNilSlice(t *testing.T) {
	got := normalizeProvides(nil)
	if got == nil || len(got) != 0 {
		t.Fatalf("normalizeProvides(nil) = %#v, want empty non-nil slice", got)
	}
}

func TestNormalizeProvidesCapsAt32(t *testing.T) {
	names := make([]string, 0, 40)
	for i := 0; i < 40; i++ {
		names = append(names, "cap"+string(rune('a'+i%26))+string(rune('a'+i/26)))
	}
	got := normalizeProvides(names)
	if len(got) != maxProvidedCapabilities {
		t.Fatalf("len = %d, want %d", len(got), maxProvidedCapabilities)
	}
	for i := 1; i < len(got); i++ {
		if got[i-1] >= got[i] {
			t.Fatalf("result not sorted/unique at %d: %q >= %q", i, got[i-1], got[i])
		}
	}
}

func TestMergeCapabilitiesCombinesAutoAndDeclared(t *testing.T) {
	got := mergeCapabilities([]string{"git", "node"}, " Jenkins, devops ,git, ,bad/name")
	want := []string{"devops", "git", "jenkins", "node"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("mergeCapabilities() = %#v, want %#v", got, want)
	}
}

func TestMergeCapabilitiesEmptyDeclaration(t *testing.T) {
	got := mergeCapabilities([]string{"docker", "git"}, "")
	want := []string{"docker", "git"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("mergeCapabilities() = %#v, want %#v", got, want)
	}
}
