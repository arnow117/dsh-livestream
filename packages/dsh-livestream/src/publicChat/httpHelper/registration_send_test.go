package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yunsur/douyin-mcp/douyin"
)

// publicBuildRegistrationInert is the shared premise of this file: the public
// build embeds no registration entry, so no digest can ever bind and every
// registration-kind send stays unavailable.
func publicBuildRegistrationInert(t *testing.T) {
	t.Helper()
	if _, digest, available := currentRegistrationPolicy(); available || digest != "" {
		t.Fatal("public build must not load an active registration policy")
	}
}

// TestRegistrationSendSharesSessionSemantics verifies over the real session
// harness that the public build keeps registration sends unavailable (no
// digest binds, no application write is made for the dedicated kind), while
// the ordinary session branch keeps its exact semantics: URL text rejected,
// ordinary text sent once.
func TestRegistrationSendSharesSessionSemantics(t *testing.T) {
	publicBuildRegistrationInert(t)
	_, public, err := douyin.GenerateECKeypair()
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	fixture := &sessionLoginFixture{qrImage: base64.StdEncoding.EncodeToString(buf.Bytes()), serverCert: public}
	client, _, err := newSessionClient(fixture)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := loginAndCaptureSession(context.Background(), client, func(string) {})
	if err != nil || uid == "" {
		t.Fatal("synthetic login or identity failed")
	}
	snapshot, err := client.PrepareSessionAuth(context.Background(), "12345")
	if err != nil {
		t.Fatal(err)
	}
	authority, proposal := grantFixture(t)
	authority.context.session = &sessionAuthContext{client: client, snapshot: snapshot}
	authority.context.materialDigest = snapshot.Digest()
	authority.deployment.principalUID, authority.deployment.roomID = uid, "12345"
	authority.qualification.principalUID = uid
	proposal.PrincipalUID, proposal.RoomID, proposal.PlatformRoomID = uid, "12345", "987654321"
	proposal.TransportKind, proposal.MaterialDigest = "session_http", snapshot.Digest()
	// 公开构建无登记策略：携带任何登记摘要的提案整体拒绝（fail-closed），
	// helper 不广告登记能力，digest 为空即普通提案。
	proposal.RegistrationPolicyDigest = strings.Repeat("ab", 32)
	rejected, err := authority.bind(proposal)
	if err != nil || rejected.grant != nil || rejected.state != "rejected" {
		t.Fatalf("registration digest proposal must not bind without a policy: %v %s", err, rejected.state)
	}
	plainAuthority, plainProposal := grantFixture(t)
	plainAuthority.context.session = &sessionAuthContext{client: client, snapshot: snapshot}
	plainAuthority.context.materialDigest = snapshot.Digest()
	plainAuthority.deployment.principalUID, plainAuthority.deployment.roomID = uid, "12345"
	plainAuthority.qualification.principalUID = uid
	plainProposal.PrincipalUID, plainProposal.RoomID, plainProposal.PlatformRoomID = uid, "12345", "987654321"
	plainProposal.TransportKind, plainProposal.MaterialDigest = "session_http", snapshot.Digest()
	committed, err := plainAuthority.bind(plainProposal)
	if err != nil || committed.grant == nil || committed.grant.RegistrationPolicyDigest != "" {
		t.Fatal("plain grant unavailable")
	}
	var requests atomic.Int32
	server := newOwnedTLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status_code":0}`)
	}))
	defer server.Close()
	target := fixtureTarget(server)
	target.originHost, target.path = "live.douyin.com", "/webcast/room/chat/"
	target.dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		if err := fixtureDialGuard(network, address); err != nil {
			return nil, err
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	auth := newSessionAuth(plainAuthority, func() (*douyin.Client, *sessionTransport, error) { return newSessionClient(fixture) })
	auth.viewState = sessionLoginView{State: "authenticated", AttemptID: "fixture-attempt", Revision: plainAuthority.revision, PrincipalUID: uid}
	private := &privateServer{authority: plainAuthority, session: auth, chatTarget: &target}
	run := func(seq uint64, requestID, sourceKey, sourceKind, contentKind, text string, grant committedGrant) string {
		send := privateSend{RequestID: requestID, SourceKey: sourceKey, RequestHash: strings.Repeat("d", 64),
			SourceKind: sourceKind, Grant: grant, Text: text, ContentKind: contentKind}
		hash, _ := canonicalHash(send)
		frame := privateFrame{Seq: seq, Kind: "send", OperationID: requestID, PayloadHash: hash}
		var response bytes.Buffer
		private.runSend(&response, frame, send)
		return readFixtureReply(t, &response).Status
	}
	// 登记专用 kind 一律不可发送：无论逐字前缀、变体还是合成正文，都不产生
	// 应用写入。
	for i, text := range []string{"报名/登记请自愿填写：", "报名/登记请自愿填写： ", "synthetic reply"} {
		if status := run(uint64(1+i), "reg-inert", "source-reg-inert", "auto", "registration_link", text, *committed.grant); status != "unavailable" {
			t.Fatalf("registration send must stay unavailable: %s", status)
		}
	}
	if requests.Load() != 0 {
		t.Fatalf("registration writes observed on public build: %d", requests.Load())
	}
	// 普通 grant：URL 正文不可发送，普通正文可用且恰好一次应用写入。
	if status := run(2, "ordinary-url", "source-ordinary-url", "manual", "", "报名/登记请自愿填写：https://example.invalid/reg", *committed.grant); status != "unavailable" {
		t.Fatalf("ordinary branch accepted URL text: %s", status)
	}
	if status := run(3, "ordinary-ok", "source-ordinary-ok", "manual", "", "synthetic reply", *committed.grant); status != "api_reported_success" || requests.Load() != 1 {
		t.Fatalf("ordinary session chat unavailable: %s requests=%d", status, requests.Load())
	}
}

// TestRegistrationRequestBuilderKeepsSessionBranches verifies the lower layer:
// without an active policy no registration branch opens, and the ordinary
// session branch keeps validPublicText for every non-registration text.
func TestRegistrationRequestBuilderKeepsSessionBranches(t *testing.T) {
	publicBuildRegistrationInert(t)
	_, public, err := douyin.GenerateECKeypair()
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	fixture := &sessionLoginFixture{qrImage: base64.StdEncoding.EncodeToString(buf.Bytes()), serverCert: public}
	client, _, err := newSessionClient(fixture)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := loginAndCaptureSession(context.Background(), client, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := client.PrepareSessionAuth(context.Background(), "12345")
	if err != nil {
		t.Fatal(err)
	}
	authority, proposal := grantFixture(t)
	authority.context.session = &sessionAuthContext{client: client, snapshot: snapshot}
	authority.context.materialDigest = snapshot.Digest()
	authority.deployment.principalUID, authority.deployment.roomID = uid, "12345"
	authority.qualification.principalUID = uid
	proposal.PrincipalUID, proposal.RoomID, proposal.PlatformRoomID = uid, "12345", "987654321"
	proposal.TransportKind, proposal.MaterialDigest = "session_http", snapshot.Digest()
	proposal.RegistrationPolicyDigest = strings.Repeat("cd", 32)
	rejected, err := authority.bind(proposal)
	if err != nil || rejected.grant != nil {
		t.Fatalf("digest proposal must not bind without a policy: %v", err)
	}
	plainAuthority, plainProposal := grantFixture(t)
	plainAuthority.context.session = &sessionAuthContext{client: client, snapshot: snapshot}
	plainAuthority.context.materialDigest = snapshot.Digest()
	plainAuthority.deployment.principalUID, plainAuthority.deployment.roomID = uid, "12345"
	plainAuthority.qualification.principalUID = uid
	plainProposal.PrincipalUID, plainProposal.RoomID, plainProposal.PlatformRoomID = uid, "12345", "987654321"
	plainProposal.TransportKind, plainProposal.MaterialDigest = "session_http", snapshot.Digest()
	committed, err := plainAuthority.bind(plainProposal)
	if err != nil || committed.grant == nil {
		t.Fatal("plain grant unavailable")
	}
	now := time.Now()
	if _, err := buildFixedRequest(plainAuthority.context, "chat", committed.grant, "报名/登记请自愿填写：https://example.invalid/reg", now); err == nil {
		t.Fatal("ordinary branch accepted URL text")
	}
	if _, err := buildFixedRequest(plainAuthority.context, "chat", committed.grant, strings.Repeat("x", 4096), now); err == nil {
		t.Fatal("ordinary oversized text accepted")
	}
	if _, err := buildFixedRequest(plainAuthority.context, "chat", committed.grant, "synthetic reply", now); err != nil {
		t.Fatal("ordinary session chat unavailable")
	}
}

// TestRegistrationStrictPayloadAndSingleTrial covers strict send framing and
// the single-write consumption for ordinary sends on the public build; the
// dedicated registration kind stays framed but never sendable.
func TestRegistrationStrictPayloadAndSingleTrial(t *testing.T) {
	publicBuildRegistrationInert(t)
	_, public, err := douyin.GenerateECKeypair()
	if err != nil {
		t.Fatal(err)
	}
	var frameImage bytes.Buffer
	if err := png.Encode(&frameImage, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	loginFixture := &sessionLoginFixture{qrImage: base64.StdEncoding.EncodeToString(frameImage.Bytes()), serverCert: public}
	sessionClient, _, err := newSessionClient(loginFixture)
	if err != nil {
		t.Fatal(err)
	}
	uid, err := loginAndCaptureSession(context.Background(), sessionClient, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := sessionClient.PrepareSessionAuth(context.Background(), "12345")
	if err != nil {
		t.Fatal(err)
	}
	authority, proposal := grantFixture(t)
	authority.context.session = &sessionAuthContext{client: sessionClient, snapshot: snapshot}
	authority.context.materialDigest = snapshot.Digest()
	authority.deployment.principalUID, authority.deployment.roomID = uid, "12345"
	authority.qualification.principalUID = uid
	proposal.PrincipalUID, proposal.RoomID, proposal.PlatformRoomID = uid, "12345", "987654321"
	proposal.TransportKind = "session_http"
	proposal.MaterialDigest = snapshot.Digest()
	committed, err := authority.bind(proposal)
	if err != nil || committed.grant == nil {
		t.Fatal("plain grant unavailable")
	}
	frameGrant, err := json.Marshal(committed.grant)
	if err != nil {
		t.Fatal(err)
	}
	valid := []byte(`{"requestId":"r","sourceKey":"s","requestHash":"` + strings.Repeat("d", 64) +
		`","sourceKind":"auto","grant":` + string(frameGrant) + `,"text":"t","contentKind":"registration_link"}`)
	if !exactSendJSON(valid) {
		t.Fatal("registration send framing rejected")
	}
	withoutKind := []byte(`{"requestId":"r","sourceKey":"s","requestHash":"` + strings.Repeat("d", 64) +
		`","sourceKind":"auto","grant":` + string(frameGrant) + `,"text":"t"}`)
	if !exactSendJSON(withoutKind) {
		t.Fatal("ordinary send framing rejected")
	}
	if exactSendJSON([]byte(`{"requestId":"r","sourceKey":"s","requestHash":"` + strings.Repeat("d", 64) +
		`","sourceKind":"auto","grant":` + string(frameGrant) + `,"text":"t","contentKind":"announcement"}`)) {
		t.Fatal("unknown content kind accepted")
	}
	if exactSendJSON([]byte(`{"requestId":"r","sourceKey":"s","requestHash":"` + strings.Repeat("d", 64) +
		`","sourceKind":"auto","grant":` + string(frameGrant) + `,"text":"t","extra":1}`)) {
		t.Fatal("extra send key accepted")
	}
	// 单条额度对普通发送的既有语义保持：一条额度恰好服务一次 beginSend。
	singleAuthority, singleProposal := grantFixture(t)
	singleAuthority.context.session = &sessionAuthContext{client: sessionClient, snapshot: snapshot}
	singleAuthority.context.materialDigest = snapshot.Digest()
	singleAuthority.deployment.principalUID, singleAuthority.deployment.roomID = uid, "12345"
	singleAuthority.qualification.principalUID = uid
	singleProposal.PrincipalUID, singleProposal.RoomID, singleProposal.PlatformRoomID = uid, "12345", "987654321"
	singleProposal.TransportKind = "session_http"
	singleProposal.MaterialDigest = snapshot.Digest()
	singleProposal.WriteLimit = 1
	singleCommitted, err := singleAuthority.bind(singleProposal)
	if err != nil || singleCommitted.grant == nil || singleCommitted.grant.WriteLimit != 1 {
		t.Fatal("single-write plain grant unavailable")
	}
	textDigest := sha256HexForTest("synthetic reply")
	boundary, _, err := singleAuthority.beginSendWithFacts("single-1", "single-source-1", strings.Repeat("d", 64),
		strings.Repeat("d", 64), textDigest, *singleCommitted.grant)
	if err != nil || boundary == nil {
		t.Fatalf("single ordinary send unavailable: %v", err)
	}
	if _, _, err := singleAuthority.beginSendWithFacts("single-2", "single-source-2", strings.Repeat("d", 64),
		strings.Repeat("d", 64), textDigest, *singleCommitted.grant); err == nil {
		t.Fatal("single quota not consumed")
	}
}

func sha256HexForTest(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// TestSessionProtocolSchemaMatchesStrictPayload keeps session_protocol.schema.json
// aligned with the actual strict parsing: the frozen schema stays untouched, the
// session schema declares the same exact key sets plus the two optional
// FEAT-016 extensions, and representative payloads contain no unknown keys.
func TestSessionProtocolSchemaMatchesStrictPayload(t *testing.T) {
	raw, err := os.ReadFile("session_protocol.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs map[string]struct {
			Required           []string         `json:"required"`
			Properties         map[string]any   `json:"properties"`
			AdditionalProps    any              `json:"additionalProperties"`
			AllOf              []map[string]any `json:"allOf"`
			Ref                string           `json:"$ref"`
			PropertiesOfRefAll map[string]any   `json:"-"`
		} `json:"$defs"`
	}
	if json.Unmarshal(raw, &schema) != nil || len(schema.Defs) == 0 {
		t.Fatal("session schema unavailable")
	}
	proposal := schema.Defs["grantProposal"]
	if proposal.AdditionalProps != false || len(proposal.Required) != len(proposalJSONKeys) {
		t.Fatalf("grant proposal keys drifted: required=%d", len(proposal.Required))
	}
	requiredSet := map[string]bool{}
	for _, key := range proposal.Required {
		requiredSet[key] = true
	}
	for _, key := range proposalJSONKeys {
		if !requiredSet[key] {
			t.Fatalf("session schema missing proposal key %s", key)
		}
	}
	if requiredSet["writeLimit"] || requiredSet["registrationPolicyDigest"] {
		t.Fatal("optional extension keys must not be required")
	}
	if _, ok := proposal.Properties["registrationPolicyDigest"]; !ok {
		t.Fatal("session schema missing registrationPolicyDigest property")
	}
	grant := schema.Defs["committedGrant"]
	if len(grant.AllOf) != 1 || grant.AllOf[0]["$ref"] != "#/$defs/grantProposal" {
		t.Fatal("committedGrant must reference the proposal definition")
	}
	for _, key := range []string{"grantId", "authorizedAtMs"} {
		found := false
		for _, required := range grant.Required {
			if required == key {
				found = true
			}
		}
		if !found {
			t.Fatalf("session schema missing committed grant key %s", key)
		}
	}
	send := schema.Defs["send"]
	if send.AdditionalProps != false || len(send.Required) != 6 {
		t.Fatalf("send keys drifted: required=%d", len(send.Required))
	}
	sendRequired := map[string]bool{}
	for _, key := range send.Required {
		sendRequired[key] = true
	}
	for _, key := range []string{"requestId", "sourceKey", "requestHash", "sourceKind", "grant", "text"} {
		if !sendRequired[key] {
			t.Fatalf("session schema missing send key %s", key)
		}
	}
	if _, ok := send.Properties["contentKind"]; !ok {
		t.Fatal("session schema missing contentKind property")
	}
	// 旧冻结 schema 保持原文件内容（本次未改，兼容性依据留在 Git 历史）。
	frozen, err := os.ReadFile("protocol.schema.json")
	if err != nil || !strings.Contains(string(frozen), "frozen_http") || strings.Contains(string(frozen), "registrationPolicyDigest") {
		t.Fatal("frozen protocol schema must stay untouched and session-only")
	}
}
