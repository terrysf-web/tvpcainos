import { useState, useEffect, useRef, useCallback } from "react";
import { C } from "./theme.js";
import RemoteMonitor from "./RemoteMonitor.jsx";

/* ══════════════════════════════════════════════════════════════════
   SOUND MONITOR — 송출 전 사운드 체크
   송출 PC에 USB 오디오 입력으로 잡힌 소스(예: Blackmagic Web Presenter)를
   브라우저가 받아 헤드폰(출력 장치)으로 미리 듣기(monitor)한다.
   - 에코/노이즈제거/자동게인 OFF → 원본 그대로
   - 입력/출력 장치 선택, 볼륨, 입력 신호 표시등
   완전히 자체 완결형: 외부 상태 의존 없음.
══════════════════════════════════════════════════════════════════ */

// 캡처(송출 피드) 같은 입력 — 우선 자동 선택
const CAPTURE_KW = [
  "web presenter", "webpresenter", "blackmagic", "decklink",
  "usb advanced audio", "usb audio", "usb capture", "x32", "x-usb", "0d8c",
];
// 내장/헤드셋 마이크 같은 입력 — 이게 잡히면 "내 소리" 경고
const MIC_KW = [
  "built-in", "built in", "내장", "macbook", "imac", "mac mini micro", "facetime",
  "iphone", "ipad", "airpods", "wh-1000", "buds", "handsfree", "hands-free",
  "headset", "마이크", "microphone", "default - ",
];
const matchKw = (label, kws) => { const l = (label || "").toLowerCase(); return kws.some((k) => l.includes(k)); };

// 캡처류를 먼저, 없으면 마이크가 아닌 첫 장치, 그것도 없으면 첫 장치
const preferInput = (devices) => {
  const cap = devices.find((d) => matchKw(d.label, CAPTURE_KW));
  if (cap) return cap.deviceId;
  const notMic = devices.find((d) => !matchKw(d.label, MIC_KW));
  if (notMic) return notMic.deviceId;
  return devices[0]?.deviceId || "";
};

export default function SoundMonitor({ user }) {
  const [open, setOpen] = useState(false);          // 카드 펼침
  const [monitoring, setMonitoring] = useState(false);
  const [inputs, setInputs] = useState([]);
  const [outputs, setOutputs] = useState([]);
  const [inId, setInId] = useState("");
  const [outId, setOutId] = useState("");
  const [vol, setVol] = useState(0.8);
  const [level, setLevel] = useState(0);            // 0~1 입력 신호 레벨
  const [err, setErr] = useState("");
  const [canPickOutput] = useState(
    () => typeof HTMLMediaElement !== "undefined" &&
      typeof HTMLMediaElement.prototype.setSinkId === "function"
  );

  const audioRef = useRef(null);
  const streamRef = useRef(null);
  const ctxRef = useRef(null);
  const rafRef = useRef(null);

  // 장치 목록 갱신 (권한 허용 후에 label이 채워짐)
  const refreshDevices = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const ins = list.filter((d) => d.kind === "audioinput");
      const outs = list.filter((d) => d.kind === "audiooutput");
      setInputs(ins);
      setOutputs(outs);
      setInId((prev) => prev || preferInput(ins));
      setOutId((prev) => prev || outs[0]?.deviceId || "");
    } catch (e) {
      /* no-op */
    }
  }, []);

  const stop = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (audioRef.current) {
      try { audioRef.current.pause(); } catch {}
      audioRef.current.srcObject = null;
    }
    if (ctxRef.current) {
      try { ctxRef.current.close(); } catch {}
      ctxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setLevel(0);
    setMonitoring(false);
  }, []);

  const start = useCallback(async (deviceId) => {
    setErr("");
    stop(); // 기존 세션 정리 후 재시작
    try {
      const mkConstraints = (id) => ({
        audio: {
          deviceId: id ? { exact: id } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
        },
        video: false,
      });

      // 1) 권한 획득 (지정 장치가 있으면 그걸로, 없으면 기본)
      let stream = await navigator.mediaDevices.getUserMedia(mkConstraints(deviceId));

      // 2) 권한이 생겼으니 라벨 포함 장치 목록 확보
      const list = await navigator.mediaDevices.enumerateDevices();
      const ins  = list.filter((d) => d.kind === "audioinput");
      const outs = list.filter((d) => d.kind === "audiooutput");
      setInputs(ins);
      setOutputs(outs);
      setOutId((prev) => prev || outs[0]?.deviceId || "");

      // 3) 실제로 잡힌 장치 확인 → 지정 안 했으면 Web Presenter로 교체
      //    (목록이 비어 처음엔 기본 마이크가 잡혀 "내 소리"가 들리는 문제 방지)
      let activeId = stream.getAudioTracks()[0]?.getSettings?.().deviceId || "";
      const targetId = deviceId || preferInput(ins);
      if (targetId && targetId !== activeId) {
        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia(mkConstraints(targetId));
        activeId = stream.getAudioTracks()[0]?.getSettings?.().deviceId || targetId;
      }
      streamRef.current = stream;
      setInId(activeId || targetId || "");

      // 잡힌 입력이 "마이크류"일 때만 경고 (내 소리). USB 오디오/캡처 장치는 정상으로 간주.
      const activeDev = ins.find((d) => d.deviceId === activeId);
      const activeLabel = activeDev?.label || "";
      const isMic = matchKw(activeLabel, MIC_KW);
      const hasCapture = ins.some((d) => matchKw(d.label, CAPTURE_KW));
      if (isMic && !hasCapture) {
        // 캡처 장치가 하나도 없음 → 보통 아이패드/폰. 송출 소리를 직접 못 들음.
        setErr("⚠️ 이 기기에는 송출 오디오 입력이 없어요. 지금 들리는 건 이 기기 마이크(내 소리)예요. 아래 '원격 듣기'로 송출 기기의 소리를 받거나, 송출 오디오가 USB로 들어오는 기기에서 열어주세요.");
      } else if (isMic && hasCapture) {
        setErr("⚠️ 지금 마이크가 잡혔어요. 아래 '입력' 목록에서 송출 오디오 장치(USB/Web Presenter)를 고르세요.");
      }

      // 4) 재생 (헤드폰) — audio 엘리먼트 사용: 출력 장치 선택(setSinkId) 지원
      const el = audioRef.current;
      el.srcObject = stream;
      el.volume = vol;
      if (canPickOutput && outId) {
        try { await el.setSinkId(outId); } catch {}
      }
      await el.play();

      // 입력 신호 레벨 측정용 analyser
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      ctxRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      const srcNode = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      srcNode.connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        setLevel(Math.min(1, rms * 2.2)); // 보기 좋게 약간 증폭
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();

      setMonitoring(true);
    } catch (e) {
      stop();
      const msg =
        e?.name === "NotAllowedError"
          ? "마이크/오디오 권한이 거부되었습니다. 브라우저 주소창의 권한 설정에서 허용해 주세요."
          : e?.name === "NotFoundError"
          ? "선택한 오디오 입력 장치를 찾을 수 없습니다. 장치 연결을 확인하세요."
          : `오디오를 시작할 수 없습니다: ${e?.message || e}`;
      setErr(msg);
    }
  }, [stop, vol, outId, canPickOutput]);

  // 볼륨 반영
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = vol;
  }, [vol]);

  // 출력 장치 변경 반영
  useEffect(() => {
    if (monitoring && canPickOutput && audioRef.current && outId) {
      audioRef.current.setSinkId(outId).catch(() => {});
    }
  }, [outId, monitoring, canPickOutput]);

  // 장치 핫플러그 감지
  useEffect(() => {
    const h = () => refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", h);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", h);
  }, [refreshDevices]);

  // 언마운트 정리
  useEffect(() => () => stop(), [stop]);

  // 카드를 펼칠 때 장치 목록 한번 조회(라벨은 권한 전까진 비어있을 수 있음)
  useEffect(() => { if (open) refreshDevices(); }, [open, refreshDevices]);

  const sel = {
    width: "100%", padding: "8px 10px", borderRadius: 8, border: `1px solid ${C.bdr}`,
    background: C.surf, color: C.txt, fontSize: 13, outline: "none",
  };
  const lvlPct = Math.round(level * 100);
  const lvlColor = level > 0.9 ? C.red : level > 0.6 ? "#FF9500" : C.grn;

  return (
    <div style={{ marginBottom: 4 }}>
      <audio ref={audioRef} style={{ display: "none" }} playsInline />

      {/* 헤더 (토글) */}
      <button
        onClick={() => setOpen((o) => !o)}
        style={{
          width: "100%", display: "flex", alignItems: "center", gap: 8,
          padding: "10px 12px", borderRadius: 12,
          border: `1.5px solid ${monitoring ? C.grn : C.bdr}`,
          background: monitoring ? `${C.grn}12` : C.surf, cursor: "pointer", textAlign: "left",
        }}
      >
        <span style={{ fontSize: 18 }}>🎧</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: C.txt }}>송출 전 사운드 체크</div>
          <div style={{ fontSize: 11, color: C.dim }}>
            {monitoring ? "모니터 중 — 헤드폰으로 재생 중" : "YouTube 나가기 전 소리 미리 듣기"}
          </div>
        </div>
        {monitoring && (
          <span style={{ fontSize: 10, fontWeight: 800, color: "#fff", background: C.grn,
            borderRadius: 5, padding: "2px 7px" }}>● ON</span>
        )}
        <span style={{ fontSize: 12, color: C.dim, transform: open ? "rotate(90deg)" : "none",
          transition: "transform .15s" }}>▶</span>
      </button>

      {/* 본문 */}
      {open && (
        <div style={{ marginTop: 8, background: C.surf, borderRadius: 12,
          border: `1px solid ${C.bdr}`, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>

          {/* 입력 장치 */}
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.dim, marginBottom: 4 }}>입력 (모니터할 소리)</div>
            <select style={sel} value={inId} onChange={(e) => {
              setInId(e.target.value);
              if (monitoring) start(e.target.value);
            }}>
              {inputs.length === 0 && <option value="">모니터 시작을 누르면 장치가 표시됩니다</option>}
              {inputs.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `입력 장치 ${d.deviceId.slice(0, 6)}`}
                </option>
              ))}
            </select>
          </div>

          {/* 출력 장치 */}
          {canPickOutput && (
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: C.dim, marginBottom: 4 }}>출력 (헤드폰)</div>
              <select style={sel} value={outId} onChange={(e) => setOutId(e.target.value)}>
                {outputs.length === 0 && <option value="">기본 출력 장치</option>}
                {outputs.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `출력 장치 ${d.deviceId.slice(0, 6)}`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* 볼륨 */}
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.dim, marginBottom: 4 }}>
              모니터 볼륨 {Math.round(vol * 100)}%
            </div>
            <input type="range" min={0} max={1} step={0.01} value={vol}
              onChange={(e) => setVol(parseFloat(e.target.value))}
              style={{ width: "100%", accentColor: C.acc }} />
          </div>

          {/* 입력 신호 표시등 */}
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.dim, marginBottom: 4 }}>
              입력 신호 {monitoring ? `${lvlPct}%` : ""}
            </div>
            <div style={{ height: 10, borderRadius: 5, background: C.bdr, overflow: "hidden" }}>
              <div style={{ height: "100%", width: `${lvlPct}%`, background: lvlColor,
                transition: "width .05s linear" }} />
            </div>
            {monitoring && level < 0.01 && (
              <div style={{ fontSize: 11, color: C.red, marginTop: 4 }}>⚠️ 신호 없음 — 입력 장치/케이블을 확인하세요</div>
            )}
          </div>

          {/* 시작/정지 */}
          <button
            onClick={() => (monitoring ? stop() : start(inId))}
            style={{
              width: "100%", padding: "11px 0", borderRadius: 10, border: "none", cursor: "pointer",
              fontSize: 14, fontWeight: 800, color: "#fff",
              background: monitoring ? C.red : C.grn,
            }}
          >
            {monitoring ? "■ 모니터 정지" : "▶ 모니터 시작 (헤드폰으로 듣기)"}
          </button>

          {err && (
            <div style={{ fontSize: 12, color: C.red, background: `${C.red}10`,
              borderRadius: 8, padding: "8px 10px" }}>{err}</div>
          )}

          <div style={{ fontSize: 11, color: C.dim, lineHeight: 1.5 }}>
            💡 이 소리는 <b>송출 PC에 USB로 연결된 입력</b>(Blackmagic Web Presenter 등)에서 들어옵니다.
            헤드폰을 끼고 소리가 정상인지 확인한 뒤 YouTube 라이브를 시작하세요.
          </div>

          {/* 원격 모니터 — 송출 PC가 송출하고, 아이패드 등에서 원격으로 듣기 */}
          <RemoteMonitor user={user} streamRef={streamRef} monitoring={monitoring} />
        </div>
      )}
    </div>
  );
}
