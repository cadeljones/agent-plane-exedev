// Copy into an isolated Agent Plane gateways/preview/tunnel test checkout.
package tunnel

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExedevPreview(t *testing.T) {
	if os.Getenv("AP_EXE_LIVE") != "1" {
		t.Skip("requires disposable controller")
	}
	dir := t.TempDir()
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	gw := testCert(t, x509.ExtKeyUsageServerAuth, serverName)
	client := testCert(t, x509.ExtKeyUsageClientAuth)
	write := func(name, typ string, data []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: data}), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("ca.pem", "CERTIFICATE", gw.Certificate[0])
	write("client.pem", "CERTIFICATE", client.Certificate[0])
	pk, _ := x509.MarshalPKCS8PrivateKey(client.PrivateKey)
	write("client.key", "PRIVATE KEY", pk)
	b, _ := x509.MarshalPKIXPublicKey(pub)
	write("lease.pub", "PUBLIC KEY", b)
	listener, err := net.Listen("unix", filepath.Join(dir, "gateway"))
	if err != nil {
		t.Fatal(err)
	}
	registry, err := NewRegistry(Config{RuntimeLeaf: client.Leaf, GatewayCertificate: gw, BrokerPublicKey: pub, HostID: "exedev",
		Pulse: func(ctx context.Context, lease string) (string, error) {
			now := time.Now().Unix()
			return signedJSON(t, key, "ap-preview-pulse+jwt", map[string]any{"aud": "exedev", "sub": testID,
				"lease_sha256": fmt.Sprintf("%x", sha256.Sum256([]byte(lease))), "iat": now, "exp": now + 10}), nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	go registry.Serve(listener)
	now := time.Now().Unix()
	grant := leaseFields(now, now+120)
	grant["aud"] = "exedev"
	grant["sub"] = fmt.Sprintf("%032x", now)
	token := signedJSON(t, key, "ap-preview+jwt", grant)
	cmd := exec.Command("node", os.Getenv("AP_PREVIEW_TEST"), dir)
	cmd.Stdin = strings.NewReader(token)
	cmd.Stderr = os.Stderr
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := cmd.Wait(); err != nil {
			t.Error(err)
		}
	}()
	if _, err := io.ReadFull(stdout, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	conn := dialRoute(t, registry)
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	fmt.Fprint(conn, "GET /proof HTTP/1.0\r\nHost: localhost\r\n\r\n")
	response, err := io.ReadAll(conn)
	if err != nil || !strings.Contains(string(response), "preview-ok") {
		t.Fatalf("preview failed: %v, %d bytes", err, len(response))
	}
	os.WriteFile(filepath.Join(dir, "done"), nil, 0600)
}
