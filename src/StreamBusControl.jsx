import { useState, useEffect, useRef, useCallback } from "react";
import { C } from "./theme.js";
import { db } from "./firebase.js";
import { doc, onSnapshot, setDoc, serverTimestamp } from "firebase/firestore";
import { isLeader, isFoh } from "./appUtils.js";

/* ══════════════════════════════════════════════════════════════════
   STREAM BUS CONTROL — 스트리밍 버스 마스터 조절
   브라우저로 소리를 모니터(SoundMonitor)한 뒤, 믹서(X32)에서 YouTube로
   나가는 스트리밍 버스(믹스 버스)의 마스터 레벨/뮤트를 바로 조절한다.

   흐름: 앱 → Firestore liveStatus/x32cmd → x32-bridge(OSC) → X32 /bus/NN
   현재값: x32/status.stream { bus, fader(0~1), muted } 실시간 구독
   권한: 리더/FOH/어드민만 조절(Firestore 규칙과 동일). 그 외는 읽기 전용.
══════════════════════════════════════════════════════════════════ */

const WRITE_THROTTLE_MS = 140; // 슬라이더 드래그 중 쓰기 간격

export default function StreamBusControl({ user }) {
  const canControl = isLeader(user?.role) || isFoh(user);

  const [open, setOpen] = useState(false);
  const [connected, setConnected] = useState(false);
  const [stale, setStale] = useState(true);
  const [busNum, setBusNum] = useState(null);
  const [remoteFader, setRemoteFader] = useState(0);
  const [muted, setMuted] = useState(false);

  const [localFader, setLocalFader] = useState(0); // 드래그 중 표시값
  const draggingRef = useRef(false);
  const lastWriteRef = useRef(0);
  const throttleTimer = useRef(null);

  // x32/status 실시간 구독
  useEffect(() => {
    const unsub = onSnapshot(doc(db, "x32", "status"), (snap) => {
      if (!snap.exists()) { setConnected(false); return; }
      const d = snap.data();
      setConnected(!!d.connected);
      const updatedAt = d.updatedAt?.toDate?.() || null;
      setStale(updatedAt ? Date.now() - updatedAt.getTime() > 10000 : true);
      const s = d.stream;
      if (s) {
        setBusNum(s.bus ?? null);
        setMuted(!!s.muted);
        const f = typeof s.fader === "number" ? s.fader : 0;
        setRemoteFader(f);
        // 드래그 중이 아니면 원격값을 로컬에 반영
        if (!draggingRef.current) setLocalFader(f);
      }
    }, () => setConnected(false));
    return unsub;
  }, []);

  const live = connected && !stale;

  const writeCmd = useCallback(async (payload) => {
    try {
      await setDoc(doc(db, "liveStatus", "x32cmd"), {
        target: "stream",
        ts: Date.now(),
        updatedAt: serverTimestamp(),
        by: user?.name || user?.uid || "",
        ...payload,
      });
    } catch (e) {
      /* 권한/네트워크 오류 무시 — UI는 낙관적 반영 */
    }
  }, [user]);

  // 슬라이더 드래그 (throttle write)
  const onFaderInput = (v) => {
    setLocalFader(v);
    draggingRef.current = true;
    const now = Date.now();
    if (now - lastWriteRef.current >= WRITE_THROTTLE_MS) {
      lastWriteRef.current = now;
      writeCmd({ type: "fader", value: v });
    } else {
      // 마지막 값 보정 쓰기 예약
      if (throttleTimer.current) clearTimeout(throttleTimer.current);
      throttleTimer.current = setTimeout(() => {
        lastWriteRef.current = Date.now();
        writeCmd({ type: "fader", value: v });
      }, WRITE_THROTTLE_MS);
    }
  };

  // 드래그 종료 — 최종값 확정 전송
  const onFaderCommit = () => {
    draggingRef.current = false;
    if (throttleTimer.current) clearTimeout(throttleTimer.current);
    writeCmd({ type: "fader", value: localFader });
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next); // 낙관적
    writeCmd({ type: "mute", muted: next });
  };

  useEffect(() => () => { if (throttleTimer.current) clearTimeout(throttleTimer.current); }, []);

  const shown = draggingRef.current ? localFader : (live ? remoteFader : localFader);
  const pct = Math.round(shown * 100);
  // X32: fader 0.75 ≈ 0 dB
  const nearUnity = Math.abs(shown - 0.75) < 0.02;
  const barColor = muted ? C.dim : pct > 92 ? C.red : C.grn;

  return (
    <div style={{ marginBottom: 4 }}>
      {/* 헤더 (토글) */}
      <button
        onClick={() => setOpen((o) => !o)}
        style={{
          width: "100%", display: "flex", alignItems: "center", gap: 8,
          padding: "10px 12px", borderRadius: 12,
          border: `1.5px solid ${live ? (muted ? C.acc : C.bdr) : C.bdr}`,
          background: live ? C.surf : C.card, cursor: "pointer", textAlign: "left",
        }}
      >
        <span style={{ fontSize: 18 }}>🎚️</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.txt }}>
            스트리밍 버스 조절 {busNum ? <span style={{ color: C.dim, fontWeight: 600 }}>· BUS {busNum}</span> : null}
          </div>
          <div style={{ fontSize: 11, color: live ? C.dim : C.dim }}>
            {!live ? "믹서 오프라인" : muted ? "🔇 뮤트됨" : `레벨 ${pct}%`}
          </div>
        </div>
        {live && (
          <span style={{ fontSize: 10, fontWeight: 800, color: "#fff",
            background: muted ? C.acc : C.grn, borderRadius: 5, padding: "2px 7px" }}>
            {muted ? "MUTE" : `${pct}%`}
          </span>
        )}
        <span style={{ fontSize: 12, color: C.dim, transform: open ? "rotate(90deg)" : "none",
          transition: "transform .15s" }}>▶</span>
      </button>

      {/* 본문 */}
      {open && (
        <div style={{ marginTop: 8, background: C.surf, borderRadius: 12,
          border: `1px solid ${C.bdr}`, padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>

          {!live && (
            <div style={{ fontSize: 12, color: C.dim, background: C.card,
              borderRadius: 8, padding: "8px 10px" }}>
              믹서 브리지가 오프라인입니다. x32-bridge가 실행 중인지 확인하세요.
            </div>
          )}

          {!canControl && (
            <div style={{ fontSize: 12, color: C.dim, background: `${C.acc}10`,
              borderRadius: 8, padding: "8px 10px" }}>
              조절 권한은 리더·FOH만 있습니다. (현재는 보기 전용)
            </div>
          )}

          {/* 페이더 */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: C.dim }}>마스터 레벨</span>
              <span style={{ fontSize: 13, fontWeight: 800, color: barColor }}>
                {pct}% {nearUnity && <span style={{ fontSize: 10, color: C.dim }}>(≈0 dB)</span>}
              </span>
            </div>
            {/* 레벨 막대 */}
            <div style={{ height: 8, borderRadius: 4, background: C.bdr, overflow: "hidden", marginBottom: 8 }}>
              <div style={{ height: "100%", width: `${pct}%`, background: barColor, transition: draggingRef.current ? "none" : "width .15s" }} />
            </div>
            <input
              type="range" min={0} max={1} step={0.005}
              value={shown}
              disabled={!canControl || !live}
              onChange={(e) => onFaderInput(parseFloat(e.target.value))}
              onMouseUp={onFaderCommit}
              onTouchEnd={onFaderCommit}
              style={{ width: "100%", accentColor: muted ? C.acc : C.acc,
                opacity: (!canControl || !live) ? 0.5 : 1 }}
            />
          </div>

          {/* 뮤트 */}
          <button
            onClick={toggleMute}
            disabled={!canControl || !live}
            style={{
              width: "100%", padding: "11px 0", borderRadius: 10, border: "none",
              cursor: (!canControl || !live) ? "default" : "pointer",
              fontSize: 14, fontWeight: 800, color: "#fff",
              background: muted ? C.grn : C.red,
              opacity: (!canControl || !live) ? 0.5 : 1,
            }}
          >
            {muted ? "🔊 스트리밍 음소거 해제" : "🔇 스트리밍 음소거"}
          </button>

          <div style={{ fontSize: 11, color: C.dim, lineHeight: 1.5 }}>
            💡 헤드폰으로 들으면서 이 페이더로 <b>YouTube로 나가는 믹스 버스</b>의 전체 음량을 조절합니다.
            변경은 믹서(X32)에 바로 반영돼요.
          </div>
        </div>
      )}
    </div>
  );
}
