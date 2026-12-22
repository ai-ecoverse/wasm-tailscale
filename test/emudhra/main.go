package main

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	_ "golang.org/x/crypto/x509roots/fallback"
)

func main() {
	dir := os.Args[1]
	files, err := filepath.Glob(filepath.Join(dir, "*.pem"))
	if err != nil || len(files) != 16 {
		fmt.Fprintf(os.Stderr, "emudhra: want 16 chains in %s, have %d\n", dir, len(files))
		os.Exit(1)
	}
	failed := 0
	for _, file := range files {
		if err := check(file); err != nil {
			fmt.Fprintf(os.Stderr, "emudhra: FAIL %s: %v\n", filepath.Base(file), err)
			failed++
		}
	}
	if failed > 0 {
		fmt.Fprintf(os.Stderr, "emudhra: %s fails %d of %d chains\n", runtime.Version(), failed, len(files))
		os.Exit(1)
	}
	fmt.Printf("emudhra: PASS %s on %s/%s refuses all %d chains, with the fallback roots and with each chain's top certificate as root\n", runtime.Version(), runtime.GOOS, runtime.GOARCH, len(files))
}

func check(file string) error {
	certs, err := load(file)
	if err != nil {
		return err
	}
	name := filepath.Base(file)
	rollover := strings.Contains(name, "rollover")
	viaFallback := !rollover && !strings.Contains(name, "-aaa-")
	at := certs[0].NotBefore
	for _, cert := range certs {
		if cert.NotBefore.After(at) {
			at = cert.NotBefore
		}
	}
	at = at.Add(time.Hour)
	top := x509.NewCertPool()
	top.AddCert(certs[len(certs)-1])
	if err := verify(certs, nil, at, viaFallback); err != nil {
		return fmt.Errorf("fallback roots: %w", err)
	}
	if err := verify(certs[:len(certs)-1], top, at, !rollover); err != nil {
		return fmt.Errorf("top certificate as root: %w", err)
	}
	return nil
}

func load(file string) ([]*x509.Certificate, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var certs []*x509.Certificate
	for block, rest := pem.Decode(data); block != nil; block, rest = pem.Decode(rest) {
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, err
		}
		certs = append(certs, cert)
	}
	if len(certs) < 2 {
		return nil, errors.New("not a chain")
	}
	return certs, nil
}

func verify(certs []*x509.Certificate, roots *x509.CertPool, at time.Time, distrusted bool) error {
	intermediates := x509.NewCertPool()
	for _, cert := range certs[1:] {
		intermediates.AddCert(cert)
	}
	_, err := certs[0].Verify(x509.VerifyOptions{
		DNSName:       certs[0].DNSNames[0],
		Roots:         roots,
		Intermediates: intermediates,
		CurrentTime:   at,
	})
	if err == nil {
		return errors.New("verified")
	}
	var invalid x509.CertificateInvalidError
	if distrusted && !(errors.As(err, &invalid) && invalid.Reason == x509.NoValidChains && invalid.Detail == "") {
		return fmt.Errorf("refused, but not as distrusted: %w", err)
	}
	return nil
}
