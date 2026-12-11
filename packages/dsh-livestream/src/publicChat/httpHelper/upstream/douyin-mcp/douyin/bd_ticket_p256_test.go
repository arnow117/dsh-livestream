package douyin

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"testing"
)

func TestDeriveECDHKeyFixedWidthScalars(t *testing.T) {
	curve := elliptic.P256()
	peerBytes := make([]byte, 32)
	peerBytes[31] = 2
	peer, err := ecdh.P256().NewPrivateKey(peerBytes)
	if err != nil {
		t.Fatal(err)
	}
	cert := "pub." + base64.StdEncoding.EncodeToString(peer.PublicKey().Bytes())

	for _, tc := range []struct {
		name      string
		d         *big.Int
		wantBytes int
	}{
		{"multiple-leading-zeros", big.NewInt(1), 1},
		{"one-leading-zero", new(big.Int).Lsh(big.NewInt(1), 240), 31},
		{"full-width", new(big.Int).Lsh(big.NewInt(1), 248), 32},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.d.Sign() <= 0 || tc.d.Cmp(curve.Params().N) >= 0 || len(tc.d.Bytes()) != tc.wantBytes {
				t.Fatal("fixture is not a valid scalar of the intended length")
			}
			raw := tc.d.FillBytes(make([]byte, 32))
			x, y := curve.ScalarBaseMult(raw)
			key := &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: curve, X: x, Y: y}, D: tc.d}
			client, err := ecdh.P256().NewPrivateKey(raw)
			if err != nil {
				t.Fatal(err)
			}
			shared, err := peer.ECDH(client.PublicKey())
			if err != nil {
				t.Fatal(err)
			}
			want, err := hkdf.Key(sha256.New, shared, nil, "", 32)
			if err != nil {
				t.Fatal(err)
			}
			ecDER, err := x509.MarshalECPrivateKey(key)
			if err != nil {
				t.Fatal(err)
			}
			pkcs8DER, err := x509.MarshalPKCS8PrivateKey(key)
			if err != nil {
				t.Fatal(err)
			}
			formats := map[string]string{
				"raw":       hex.EncodeToString(raw),
				"ec-pem":    string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: ecDER})),
				"pkcs8-pem": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8DER})),
			}
			for format, input := range formats {
				t.Run(format, func(t *testing.T) {
					got, err := DeriveECDHKey(input, cert)
					if err != nil {
						t.Fatalf("derive: %v", err)
					}
					if !bytes.Equal(got, want) {
						t.Fatal("derived HKDF key differs from the independent peer ECDH result")
					}
				})
			}
		})
	}
}

func TestDeriveECDHKeyRejectsInvalidInputs(t *testing.T) {
	peerBytes := make([]byte, 32)
	peerBytes[31] = 2
	peer, err := ecdh.P256().NewPrivateKey(peerBytes)
	if err != nil {
		t.Fatal(err)
	}
	cert := "pub." + base64.StdEncoding.EncodeToString(peer.PublicKey().Bytes())
	valid := make([]byte, 32)
	valid[31] = 1
	for _, input := range []string{"not-hex", hex.EncodeToString(make([]byte, 32)), hex.EncodeToString(elliptic.P256().Params().N.FillBytes(make([]byte, 32)))} {
		if _, err := DeriveECDHKey(input, cert); err == nil {
			t.Fatal("invalid private key accepted")
		}
	}
	for _, invalidCert := range []string{"pub.%%%", "pub." + base64.StdEncoding.EncodeToString([]byte{4, 1, 2})} {
		if _, err := DeriveECDHKey(hex.EncodeToString(valid), invalidCert); err == nil {
			t.Fatal("invalid peer point accepted")
		}
	}
	wrongCurve := elliptic.P384()
	x, y := wrongCurve.ScalarBaseMult(valid)
	key := &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: wrongCurve, X: x, Y: y}, D: big.NewInt(1)}
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	wrongPEM := string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}))
	if _, err := DeriveECDHKey(wrongPEM, cert); err == nil {
		t.Fatal("non-P-256 private key accepted")
	}
}
