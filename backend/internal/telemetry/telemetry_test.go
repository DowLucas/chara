package telemetry

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestUserRange(t *testing.T) {
	for n, want := range map[int64]string{0: "0-1", 1: "0-1", 2: "2-5", 5: "2-5", 6: "6-20", 20: "6-20", 21: "21+", 9000: "21+"} {
		assert.Equal(t, want, UserRange(n), "n=%d", n)
	}
}

func TestPingValid(t *testing.T) {
	ok := Ping{InstanceID: "ABCDEFGHIJKLMNOPQRSTUVWXYZ", Version: "10cf7bb", Users: "2-5"}
	assert.True(t, ok.Valid())

	for name, mutate := range map[string]func(*Ping){
		"empty id":        func(p *Ping) { p.InstanceID = "" },
		"short id":        func(p *Ping) { p.InstanceID = "ABC" },
		"id with markup":  func(p *Ping) { p.InstanceID = "<script>alert(1)</script>." },
		"empty version":   func(p *Ping) { p.Version = "" },
		"long version":    func(p *Ping) { p.Version = "123456789012345678901" },
		"version charset": func(p *Ping) { p.Version = "1.0|x" },
		"exact count":     func(p *Ping) { p.Users = "3" },
	} {
		p := ok
		mutate(&p)
		assert.False(t, p.Valid(), name)
	}
}
