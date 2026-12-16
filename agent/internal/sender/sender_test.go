package sender

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSendStatuses(t *testing.T) {
	status := http.StatusAccepted
	var gotAuth, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"error":"плохо"}`))
	}))
	defer srv.Close()
	c := New(srv.URL, "tok", "0.1.0")
	ctx := context.Background()

	if err := c.Send(ctx, []byte(`{"seq":1}`)); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer tok" || gotBody != `{"seq":1}` {
		t.Fatalf("запрос: %q %q", gotAuth, gotBody)
	}
	status = http.StatusBadRequest
	if err := c.Send(ctx, nil); !errors.Is(err, ErrRejected) {
		t.Fatalf("400: %v", err)
	}
	status = http.StatusUnauthorized
	if err := c.Send(ctx, nil); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("401: %v", err)
	}
	status = http.StatusBadGateway
	if err := c.Send(ctx, nil); err == nil || errors.Is(err, ErrRejected) {
		t.Fatalf("502: %v", err)
	}
}

func TestRegister(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/devices/register" {
			w.WriteHeader(404)
			return
		}
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"device_id":"d1","token":"t1","name":"ПК"}`))
	}))
	defer srv.Close()
	r, err := Register(context.Background(), srv.URL, "ABCD-2345", "0.1.0")
	if err != nil || r.DeviceID != "d1" || r.Token != "t1" {
		t.Fatalf("%+v %v", r, err)
	}
}
