import { useState, useEffect, useRef, useCallback } from "react";
import { C } from "./theme.js";
import { db } from "./firebase.js";
import {
  doc, collection, setDoc, updateDoc, addDoc, deleteDoc,
  onSnapshot, serverTimestamp,
} from "firebase/firestore";

/* ══════════════════════════════════════════════════════════════════
   REMOTE MONITOR — 원격 사운드 모니터 (WebRTC)
   송출 PC(host)가 Web Presenter로 잡은 소리를 다른 기기(아이패드 등 viewer)로
   실시간 전송한다. 소리는 P2P(WebRTC), 신호 교환(SDP/ICE)만 Firestore 경유.

   - Host: SoundMonitor가 캡처한 localStream을 1→N 뷰어에게 송출
   - Viewer: 호스트 소리를 수신해 헤드폰으로 재생 (iOS/아이패드 지원)

   Firestore 구조 (webrtcMon):
     webrtcMon/host                → { active, by, ts }
     webrtcMon/{viewerId}          → { role:'viewer', offer, answer, by, ts }
     webrtcMon/{viewerId}/viewerCand/*  → 뷰어 ICE 후보
     webrtcMon/{viewerId}/hostCand/*    → 호스트 ICE 후보
══════════════════════════════════════════════════════════════════ */

const ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export default function RemoteMonitor({ user, streamRef, monitoring }) {
  // ── 호스트(송출) 상태
  const [broadcasting, setBroadcasting] = useState(false);
  const [viewerCount, setViewerCount] = useState(0);
  const hostPcs = useRef(new Map());      // viewerId → { pc, unsubCand }
  const hostUnsub = useRef(null);

  // ── 뷰어(수신) 상태
  const [listening, setListening] = useState(false);
  const [listenState, setListenState] = useState(""); // '연결 중'|'수신 중'|'연결 끊김'
  const [hostActive, setHostActive] = useState(false);
  const [vol, setVol] = useState(1);
  const viewerPc = useRef(null);
  const viewerDocId = useRef(null);
  const viewerUnsubs = useRef([]);
  const audioRef = useRef(null);

  const byName = user?.name || user?.uid || "";

  /* ─────────── 호스트가 송출 중인지 표시 (뷰어 안내용) ─────────── */
  useEffect(() => {
    const unsub = onSnapshot(doc(db, "webrtcMon", "host"), (s) => {
      setHostActive(s.exists() && s.data()?.active === true);
    }, () => {});
    return unsub;
  }, []);

  /* ══════════════ 호스트(송출 PC) ══════════════ */
  const closeHostViewer = useCallback((id) => {
    const h = hostPcs.current.get(id);
    if (h) {
      try { h.unsubCand?.(); } catch {}
      try { h.pc.close(); } catch {}
      hostPcs.current.delete(id);
      setViewerCount(hostPcs.current.size);
    }
  }, []);

  const stopBroadcast = useCallback(async () => {
    try { hostUnsub.current?.(); } catch {}
    hostUnsub.current = null;
    for (const id of Array.from(hostPcs.current.keys())) closeHostViewer(id);
    setBroadcasting(false);
    setViewerCount(0);
    try { await setDoc(doc(db, "webrtcMon", "host"), { active: false, by: byName, ts: serverTimestamp() }, { merge: true }); } catch {}
  }, [byName, closeHostViewer]);

  const startBroadcast = useCallback(async () => {
    const stream = streamRef?.current;
    const track = stream?.getAudioTracks?.()[0];
    if (!track) return;
    await setDoc(doc(db, "webrtcMon", "host"), { active: true, by: byName, ts: serverTimestamp() });
    setBroadcasting(true);

    // 뷰어 문서들을 구독 → 신규 offer마다 PeerConnection 생성/응답
    hostUnsub.current = onSnapshot(collection(db, "webrtcMon"), (qs) => {
      qs.docChanges().forEach(async (ch) => {
        const id = ch.doc.id;
        if (id === "host") return;
        const d = ch.doc.data();
        if (d?.role !== "viewer") return;

        if (ch.type === "removed") { closeHostViewer(id); return; }
        if (ch.type === "added" && d.offer && !hostPcs.current.has(id)) {
          try {
            const pc = new RTCPeerConnection(ICE);
            hostPcs.current.set(id, { pc, unsubCand: null });
            setViewerCount(hostPcs.current.size);

            pc.addTrack(track, stream);
            pc.onicecandidate = (e) => {
              if (e.candidate) addDoc(collection(db, "webrtcMon", id, "hostCand"), e.candidate.toJSON()).catch(() => {});
            };
            pc.onconnectionstatechange = () => {
              if (["failed", "closed", "disconnected"].includes(pc.connectionState)) closeHostViewer(id);
            };

            await pc.setRemoteDescription(d.offer);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await updateDoc(doc(db, "webrtcMon", id), { answer: { type: answer.type, sdp: answer.sdp } });

            const unsubCand = onSnapshot(collection(db, "webrtcMon", id, "viewerCand"), (cs) => {
              cs.docChanges().forEach((c) => {
                if (c.type === "added") pc.addIceCandidate(c.doc.data()).catch(() => {});
              });
            });
            const h = hostPcs.current.get(id);
            if (h) h.unsubCand = unsubCand;
          } catch {
            closeHostViewer(id);
          }
        }
      });
    }, () => {});
  }, [streamRef, byName, closeHostViewer]);

  // 로컬 모니터가 꺼지면 송출도 중단
  useEffect(() => {
    if (!monitoring && broadcasting) stopBroadcast();
  }, [monitoring, broadcasting, stopBroadcast]);

  /* ══════════════ 뷰어(아이패드 등) ══════════════ */
  const stopListen = useCallback(async () => {
    viewerUnsubs.current.forEach((u) => { try { u(); } catch {} });
    viewerUnsubs.current = [];
    try { viewerPc.current?.close(); } catch {}
    viewerPc.current = null;
    if (audioRef.current) { try { audioRef.current.pause(); } catch {} audioRef.current.srcObject = null; }
    const id = viewerDocId.current;
    viewerDocId.current = null;
    setListening(false);
    setListenState("");
    if (id) { try { await deleteDoc(doc(db, "webrtcMon", id)); } catch {} }
  }, []);

  const startListen = useCallback(async () => {
    setListenState("연결 중…");
    try {
      const id = rid();
      viewerDocId.current = id;
      const pc = new RTCPeerConnection(ICE);
      viewerPc.current = pc;
      pc.addTransceiver("audio", { direction: "recvonly" });

      pc.ontrack = (e) => {
        const el = audioRef.current;
        if (el) {
          el.srcObject = e.streams[0];
          el.volume = vol;
          el.play().catch(() => {});
        }
        setListenState("수신 중");
      };
      pc.onicecandidate = (e) => {
        if (e.candidate) addDoc(collection(db, "webrtcMon", id, "viewerCand"), e.candidate.toJSON()).catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") setListenState("수신 중");
        else if (["failed", "disconnected", "closed"].includes(pc.connectionState)) setListenState("연결 끊김");
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await setDoc(doc(db, "webrtcMon", id), {
        role: "viewer", by: byName, ts: serverTimestamp(),
        offer: { type: offer.type, sdp: offer.sdp }, answer: null,
      });

      setListening(true);

      // answer 수신
      viewerUnsubs.current.push(onSnapshot(doc(db, "webrtcMon", id), (s) => {
        const d = s.data();
        if (d?.answer && pc.signalingState !== "stable" && !pc.currentRemoteDescription) {
          pc.setRemoteDescription(d.answer).catch(() => {});
        }
      }, () => {}));
      // 호스트 ICE 후보 수신
      viewerUnsubs.current.push(onSnapshot(collection(db, "webrtcMon", id, "hostCand"), (cs) => {
        cs.docChanges().forEach((c) => {
          if (c.type === "added") pc.addIceCandidate(c.doc.data()).catch(() => {});
        });
      }, () => {}));
    } catch (e) {
      setListenState("오류: " + (e?.message || e));
      stopListen();
    }
  }, [byName, vol, stopListen]);

  // 볼륨 반영
  useEffect(() => { if (audioRef.current) audioRef.current.volume = vol; }, [vol]);

  // 언마운트 정리
  useEffect(() => () => { stopBroadcast(); stopListen(); }, [stopBroadcast, stopListen]);

  const btn = (bg) => ({
    width: "100%", padding: "11px 0", borderRadius: 10, border: "none", cursor: "pointer",
    fontSize: 14, fontWeight: 800, color: "#fff", background: bg,
  });

  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px dashed ${C.bdr}`,
      display: "flex", flexDirection: "column", gap: 10 }}>
      <audio ref={audioRef} style={{ display: "none" }} playsInline />

      <div style={{ fontSize: 12, fontWeight: 800, color: C.txt }}>📡 원격 모니터</div>

      {/* 호스트: 로컬 모니터 중일 때만 송출 가능 */}
      {monitoring ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <button onClick={() => (broadcasting ? stopBroadcast() : startBroadcast())}
            style={btn(broadcasting ? C.red : C.pur)}>
            {broadcasting ? `■ 원격 송출 중지 (수신 ${viewerCount}명)` : "📡 이 소리 원격 송출 (다른 기기로)"}
          </button>
          <div style={{ fontSize: 11, color: C.dim, lineHeight: 1.5 }}>
            송출 PC에서 켜면, 다른 기기(아이패드)에서 아래 <b>원격 듣기</b>로 이 소리를 실시간으로 들을 수 있어요.
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 11, color: C.dim }}>
          (이 기기에서 소리를 <b>송출</b>하려면 위에서 먼저 <b>모니터 시작</b> 하세요. — 보통 송출 PC에서)
        </div>
      )}

      {/* 뷰어: 원격 듣기 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <button onClick={() => (listening ? stopListen() : startListen())}
          style={btn(listening ? C.red : C.grn)}>
          {listening ? `■ 원격 듣기 중지${listenState ? ` (${listenState})` : ""}` : "🎧 원격 듣기 (송출 PC 소리 받기)"}
        </button>
        {!listening && (
          <div style={{ fontSize: 11, color: hostActive ? C.grn : C.dim }}>
            {hostActive ? "🟢 지금 송출 중인 PC가 있어요 — 눌러서 들으세요." : "⚪ 현재 송출 중인 PC 없음 (송출 PC에서 '원격 송출'을 켜야 해요)"}
          </div>
        )}
        {listening && (
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.dim, marginBottom: 4 }}>
              듣기 볼륨 {Math.round(vol * 100)}%
            </div>
            <input type="range" min={0} max={1} step={0.01} value={vol}
              onChange={(e) => setVol(parseFloat(e.target.value))}
              style={{ width: "100%", accentColor: C.acc }} />
          </div>
        )}
      </div>
    </div>
  );
}
