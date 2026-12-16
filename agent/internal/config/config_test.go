package config

import (
	"testing"
	"time"
)

func TestSaveLoadAndSeq(t *testing.T) {
	dir := t.TempDir()
	c := &Config{ServerURL: "https://example.apigw.yandexcloud.net", DeviceID: "d1", Token: "t"}
	if err := Save(dir, c); err != nil {
		t.Fatal(err)
	}
	got, err := Load(dir)
	if err != nil || *got != *c {
		t.Fatalf("Load: %+v %v", got, err)
	}
	if got.Interval() != 5*time.Minute {
		t.Fatalf("interval %v", got.Interval())
	}
	for want := int64(1); want <= 3; want++ {
		seq, err := NextSeq(dir)
		if err != nil || seq != want {
			t.Fatalf("NextSeq = %d, %v; want %d", seq, err, want)
		}
	}
	if err := ResetSeq(dir); err != nil {
		t.Fatal(err)
	}
	if seq, _ := NextSeq(dir); seq != 1 {
		t.Fatalf("после сброса seq = %d", seq)
	}
}

func TestValidateServerURL(t *testing.T) {
	for _, ok := range []string{"https://a.b", "http://localhost:8788"} {
		if err := ValidateServerURL(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "http://example.com", "ftp://x", "example.com"} {
		if ValidateServerURL(bad) == nil {
			t.Errorf("%s: ожидалась ошибка", bad)
		}
	}
}
