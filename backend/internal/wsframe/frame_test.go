package wsframe

import (
	"bytes"
	"strings"
	"testing"
)

func TestAcceptKeyKnownVector(t *testing.T) {
	// RFC 6455 §1.3 的示例：key "dGhlIHNhbXBsZSBub25jZQ==" → accept "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	got := AcceptKey("dGhlIHNhbXBsZSBub25jZQ==")
	if got != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("AcceptKey 不对: %s", got)
	}
}

func TestEncodeDecodeRoundTrip(t *testing.T) {
	payload := []byte(`{"kind":"item/started","threadId":"t1"}`)
	raw := Encode(OpText, payload)

	f, err := ReadFrame(bytes.NewReader(raw), 0)
	if err != nil {
		t.Fatal(err)
	}
	if f.Op != OpText || !f.Fin {
		t.Fatalf("帧头不对: op=%d fin=%v", f.Op, f.Fin)
	}
	if !bytes.Equal(f.Payload, payload) {
		t.Fatalf("载荷不对: %s", f.Payload)
	}
}

func TestReadMessageAggregatesFragments(t *testing.T) {
	// 手工构造两个分片：OpText(Fin=false) + OpContinuation(Fin=true)。
	f1 := Encode(OpText, []byte("hel"))
	f1[0] &^= 0x80 // 清掉 FIN
	f2 := Encode(OpContinuation, []byte("lo"))
	raw := append(f1, f2...)

	var r Reader
	op, payload, err := r.ReadMessage(bytes.NewReader(raw), 0)
	if err != nil {
		t.Fatal(err)
	}
	if op != OpText {
		t.Fatalf("op 不对: %d", op)
	}
	if string(payload) != "hello" {
		t.Fatalf("聚合结果不对: %s", payload)
	}
}

func TestReadMessageControlFrameInterleaved(t *testing.T) {
	// 分片中途插一个 Ping：应先返回 Ping，再继续聚合。
	f1 := Encode(OpText, []byte("a"))
	f1[0] &^= 0x80
	ping := Encode(OpPing, []byte("p"))
	f2 := Encode(OpContinuation, []byte("b"))
	raw := append(append(f1, ping...), f2...)

	var r Reader
	rd := bytes.NewReader(raw)
	op, payload, err := r.ReadMessage(rd, 0)
	if err != nil {
		t.Fatal(err)
	}
	if op != OpPing || string(payload) != "p" {
		t.Fatalf("应返回 Ping: op=%d payload=%s", op, payload)
	}
	op, payload, err = r.ReadMessage(rd, 0)
	if err != nil {
		t.Fatal(err)
	}
	if op != OpText || string(payload) != "ab" {
		t.Fatalf("续聚合不对: op=%d payload=%s", op, payload)
	}
}

func TestMaskedFrameRoundTrip(t *testing.T) {
	// 模拟浏览器：掩码帧。服务端 ReadFrame 应能解掩码。
	payload := []byte("hi")
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	raw := EncodeMasked(OpText, payload, mask)

	f, err := ReadFrame(bytes.NewReader(raw), 0)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(f.Payload, payload) {
		t.Fatalf("解掩码失败: %s", f.Payload)
	}
}

func TestTooLargeRejected(t *testing.T) {
	// 长度字段声称 100 字节，但上限只给 10。
	big := Encode(OpText, bytes.Repeat([]byte("x"), 100))
	_, err := ReadFrame(bytes.NewReader(big), 10)
	if err == nil {
		t.Fatal("应拒绝超限帧")
	}
	if !strings.Contains(err.Error(), "too large") {
		t.Fatalf("错误类型不对: %v", err)
	}
}

func TestEncodeCloseWithCode(t *testing.T) {
	raw := EncodeClose(1000)
	f, err := ReadFrame(bytes.NewReader(raw), 0)
	if err != nil {
		t.Fatal(err)
	}
	if f.Op != OpClose {
		t.Fatalf("应是 close 帧: %d", f.Op)
	}
	if len(f.Payload) != 2 {
		t.Fatalf("close 载荷应为 2 字节，实际 %d", len(f.Payload))
	}
}
