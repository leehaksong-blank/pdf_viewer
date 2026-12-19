const { useState, useEffect, useMemo, useRef } = React;

const MODEL_CANDIDATES = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-flash-latest"
];

const hasKorean = (str) => /[가-힣]/.test(str || "");

const splitSentences = (text) =>
  (text || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);

const pairSentences = (raw) => {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    if (!hasKorean(cur)) {
      const next = raw[i + 1] || "";
      if (hasKorean(next)) {
        out.push({ en: cur, ko: next });
        i += 1;
      } else {
        out.push({ en: cur, ko: "" });
      }
    } else {
      out.push({ en: "", ko: cur });
    }
  }
  return out;
};

function App() {
  const [docTitle, setDocTitle] = useState(() => localStorage.getItem("pdf_viewer_title") || "document");
  const [items, setItems] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pdf_viewer_items") || "[]");
    } catch {
      return [];
    }
  });
  const [idx, setIdx] = useState(0);
  const [mode, setMode] = useState("single"); // "single" | "list"
  const [hideKo, setHideKo] = useState(false);

  const [apiKey, setApiKey] = useState(() => localStorage.getItem("gemini_api_key") || "");
  const [modelName, setModelName] = useState(
    () => localStorage.getItem("pdf_viewer_model") || MODEL_CANDIDATES[0]
  );

  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const stopRef = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem("pdf_viewer_title", docTitle);
      localStorage.setItem("pdf_viewer_items", JSON.stringify(items));
    } catch {}
  }, [docTitle, items]);

  useEffect(() => {
    localStorage.setItem("gemini_api_key", apiKey);
  }, [apiKey]);

  useEffect(() => {
    localStorage.setItem("pdf_viewer_model", modelName);
  }, [modelName]);

  const doneCount = useMemo(
    () => items.filter((r) => r && r.ko && r.ko.trim()).length,
    [items]
  );

  const handlePdfUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!window.pdfjsLib) {
      alert("PDF.js가 로드되지 않았습니다. 네트워크나 차단 확장프로그램을 확인해 주세요.");
      return;
    }

    setBusy(true);
    setStatus(`⏳ ${file.name} 텍스트 추출 중...`);
    try {
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      let fullText = "";
      for (let p = 1; p <= pdf.numPages; p++) {
        setStatus(`⏳ 페이지 추출 중 (${p} / ${pdf.numPages})`);
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        fullText += content.items.map((it) => it.str).join(" ") + "\n";
      }
      const paired = pairSentences(splitSentences(fullText));
      setDocTitle(file.name.replace(/\.pdf$/i, ""));
      setItems(paired);
      setIdx(0);
      setStatus(`✅ ${paired.length}문장 추출 완료`);
    } catch (err) {
      alert("PDF 로딩 오류: " + err.message);
      setStatus("");
    } finally {
      setBusy(false);
    }
  };

  const translateOne = async (enText) => {
    const candidates = [modelName.trim(), ...MODEL_CANDIDATES].filter(
      (v, i, a) => v && a.indexOf(v) === i
    );
    let lastErr = null;

    for (const model of candidates) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `다음 영어 문장을 자연스러운 한국어로만 번역하세요. 부연 설명 없이 번역문만 출력하세요.\n\n${enText}`
                }]
              }]
            })
          }
        );
        const data = await res.json();
        if (data.error) {
          const msg = data.error.message || "";
          lastErr = new Error(`[${model}] ${msg}`);
          const lower = msg.toLowerCase();
          if (res.status === 404 || lower.includes("no longer available") || lower.includes("not found")) {
            continue;
          }
          throw lastErr;
        }
        return (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("사용 가능한 모델이 없습니다.");
  };

  const handleTranslateAll = async () => {
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");
    if (!items.length) return alert("먼저 PDF 또는 JSON을 불러오세요.");

    setBusy(true);
    stopRef.current = false;
    const next = items.map((r) => ({ ...r }));

    try {
      for (let i = 0; i < next.length; i++) {
        if (stopRef.current) {
          setStatus(`⏸️ 중지됨 (${i}/${next.length} 진행, JSON 저장 가능)`);
          break;
        }
        if (!next[i].en || next[i].ko?.trim()) continue;

        setStatus(`⚡ 전체 해석 중 (${i + 1} / ${next.length})`);
        next[i].ko = await translateOne(next[i].en);
        if ((i + 1) % 3 === 0 || i === next.length - 1) {
          setItems([...next]);
        }
      }
      if (!stopRef.current) {
        setStatus(`🎉 전체 해석 완료 (${next.filter((r) => r.ko?.trim()).length}/${next.length})`);
      }
    } catch (err) {
      setItems([...next]);
      setStatus(`⚠️ 중단됨: ${err.message} (다시 누르면 이어서 진행)`);
    } finally {
      setBusy(false);
      stopRef.current = false;
    }
  };

  const handleExportJson = () => {
    const payload = { title: docTitle, savedAt: new Date().toISOString(), sentences: items };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${docTitle || "pdf_viewer"}_ko.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const arr = Array.isArray(parsed) ? parsed : parsed?.sentences;
        if (!Array.isArray(arr) || !arr.length) return alert("문장 배열이 없습니다.");
        if (parsed?.title) setDocTitle(parsed.title);
        setItems(arr.map((r) => ({ en: r.en || "", ko: r.ko || "" })));
        setIdx(0);
        setStatus(`📂 ${file.name} 불러오기 완료 (${arr.length}문장)`);
      } catch (err) {
        alert("JSON 파싱 오류: " + err.message);
      }
    };
    reader.readAsText(file);
  };

  const speak = (text) => {
    if (!text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = 0.92;
    window.speechSynthesis.speak(u);
  };

  const cur = items[idx] || { en: "", ko: "" };

  return (
    <div className="min-h-screen p-6 max-w-4xl mx-auto space-y-4">
      <header className="bg-slate-900 text-white p-4 rounded-xl flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[11px] text-amber-400 font-bold">pdf_viewer</div>
          <h1 className="text-lg font-bold">{docTitle} ({doneCount}/{items.length} 해석됨)</h1>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <label className="px-3 py-2 bg-amber-500 text-slate-950 font-bold rounded cursor-pointer">
            📂 PDF 불러오기
            <input type="file" accept=".pdf" onChange={handlePdfUpload} className="hidden" />
          </label>
          <button onClick={handleTranslateAll} disabled={busy} className="px-3 py-2 bg-blue-600 rounded font-bold disabled:opacity-50">
            ⚡ 전체 해석
          </button>
          {busy && (
            <button onClick={() => { stopRef.current = true; }} className="px-3 py-2 bg-rose-600 rounded font-bold">
              ⏹ 중지
            </button>
          )}
          <button onClick={handleExportJson} disabled={!items.length} className="px-3 py-2 bg-emerald-700 rounded font-bold disabled:opacity-50">
            💾 JSON 저장
          </button>
          <label className="px-3 py-2 bg-indigo-700 rounded font-bold cursor-pointer">
            📥 JSON 불러오기
            <input type="file" accept=".json" onChange={handleImportJson} className="hidden" />
          </label>
        </div>
      </header>

      <div className="bg-amber-50 border border-amber-200 p-3 rounded-xl flex flex-wrap gap-2 text-xs">
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Gemini API Key"
          className="flex-1 min-w-[180px] px-3 py-1.5 rounded border bg-white"
        />
        <input
          type="text"
          value={modelName}
          onChange={(e) => setModelName(e.target.value)}
          placeholder="모델명"
          className="w-52 px-3 py-1.5 rounded border bg-white"
        />
        <button onClick={() => setMode(mode === "single" ? "list" : "single")} className="px-3 py-1.5 bg-slate-800 text-white rounded font-bold">
          {mode === "single" ? "📜 전체 리스트" : "🗂️ 한 문장 보기"}
        </button>
        <button onClick={() => setHideKo(!hideKo)} className="px-3 py-1.5 bg-stone-700 text-white rounded font-bold">
          {hideKo ? "👀 해석 보이기" : "🙈 해석 가리기"}
        </button>
      </div>

      {status && <div className="text-xs font-bold text-blue-800">{status}</div>}

      {!items.length ? (
        <div className="bg-white border rounded-xl p-10 text-center text-sm text-slate-500">
          PDF를 열거나 저장해 둔 JSON을 불러오세요.
        </div>
      ) : mode === "single" ? (
        <div className="space-y-3">
          <div className="flex justify-between items-center text-xs font-bold">
            <span>{idx + 1} / {items.length}</span>
            <div className="flex gap-2">
              <button disabled={idx === 0} onClick={() => setIdx((i) => i - 1)} className="px-3 py-1.5 bg-white border rounded disabled:opacity-40">◀ 이전</button>
              <button disabled={idx >= items.length - 1} onClick={() => setIdx((i) => i + 1)} className="px-3 py-1.5 bg-slate-900 text-white rounded disabled:opacity-40">다음 ▶</button>
            </div>
          </div>
          <div className="bg-white border rounded-xl p-6 space-y-4">
            <div className="flex justify-between items-center border-b pb-2">
              <span className="font-bold">Sentence {String(idx + 1).padStart(2, "0")}</span>
              {cur.en && <button onClick={() => speak(cur.en)} className="px-2.5 py-1 bg-amber-100 text-amber-900 rounded text-xs font-bold">🔊 발음</button>}
            </div>
            <p className="text-[15pt] leading-relaxed">{cur.en}</p>
            <p className={`p-4 bg-stone-50 border-l-4 border-stone-800 rounded text-[14pt] leading-relaxed ${hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""}`}>
              {cur.ko || "(해석 없음)"}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((row, i) => (
            <div key={i} className="bg-white border rounded-xl p-5 space-y-3">
              <div className="flex justify-between items-center text-xs font-bold text-slate-600">
                <span>Sentence {String(i + 1).padStart(2, "0")}</span>
                {row.en && <button onClick={() => speak(row.en)} className="px-2 py-1 bg-amber-100 text-amber-900 rounded">🔊 발음</button>}
              </div>
              <p className="text-[14pt] leading-relaxed">{row.en}</p>
              <p className={`p-3 bg-stone-50 border-l-4 border-stone-800 rounded text-[13.5pt] leading-relaxed ${hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""}`}>
                {row.ko || "(해석 없음)"}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
