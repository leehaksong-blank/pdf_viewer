const { useState, useEffect, useMemo } = React;

const DEFAULT_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite"
];

const splitIntoSentences = (text) => {
  const cleaned = (text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  return cleaned
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
};

const hasKorean = (str) => /[가-힣]/.test(str || "");

const pairSentences = (rawSentences) => {
  const rows = [];
  for (let i = 0; i < rawSentences.length; i++) {
    const cur = rawSentences[i];
    if (!hasKorean(cur)) {
      const next = rawSentences[i + 1] || "";
      if (hasKorean(next)) {
        rows.push({ en: cur, ko: next });
        i += 1;
      } else {
        rows.push({ en: cur, ko: "" });
      }
    } else {
      rows.push({ en: "", ko: cur });
    }
  }
  return rows;
};

function App() {
  const [docTitle, setDocTitle] = useState(() => localStorage.getItem("pdf_viewer_title") || "uploaded_pdf");
  const [items, setItems] = useState(() => {
    try {
      const saved = localStorage.getItem("pdf_viewer_items");
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [currentIdx, setCurrentIdx] = useState(0);
  const [viewMode, setViewMode] = useState("single"); // "single" | "list"
  const [hideKo, setHideKo] = useState(false);

  const [apiKey, setApiKey] = useState(() => localStorage.getItem("gemini_api_key") || "");
  const [modelName, setModelName] = useState(() => localStorage.getItem("gemini_model_name") || DEFAULT_MODELS[0]);

  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);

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
    localStorage.setItem("gemini_model_name", modelName);
  }, [modelName]);

  const translatedCount = useMemo(
    () => items.filter((row) => row && row.ko && row.ko.trim()).length,
    [items]
  );

  // 1. PDF 파일 로딩 및 한 문장씩 분리
  const handlePdfUpload = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;

    if (!window.pdfjsLib) {
      alert("index.html에 pdf.js 스크립트가 로드되지 않았습니다.");
      return;
    }

    setBusy(true);
    setStatus(`⏳ ${file.name} 텍스트 추출 중...`);

    try {
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      let fullText = "";

      for (let p = 1; p <= pdf.numPages; p++) {
        setStatus(`⏳ 페이지 추출 중 (${p} / ${pdf.numPages})...`);
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        fullText += content.items.map((it) => it.str).join(" ") + "\n";
      }

      const paired = pairSentences(splitIntoSentences(fullText));
      setDocTitle(file.name.replace(/\.pdf$/i, ""));
      setItems(paired);
      setCurrentIdx(0);
      setStatus(`✅ ${paired.length}문장 추출 완료 (스캔 이미지 PDF는 별도 OCR 필요)`);
    } catch (err) {
      alert("PDF 로딩 오류: " + err.message);
      setStatus("");
    } finally {
      setBusy(false);
    }
  };

  // 단일 문장 번역 (모델 입력값 + fallback)
  const translateOne = async (enText) => {
    const candidates = [modelName.trim(), ...DEFAULT_MODELS].filter(
      (v, i, arr) => v && arr.indexOf(v) === i
    );
    let lastErr = null;

    for (const m of candidates) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `다음 영어 문장을 자연스러운 한국어로만 번역하세요. 설명이나 따옴표 없이 번역문만 출력:\n\n${enText}`
                }]
              }]
            })
          }
        );
        const data = await res.json();
        if (data.error) {
          lastErr = new Error(`[${m}] ${data.error.message}`);
          const lower = (data.error.message || "").toLowerCase();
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
    throw lastErr || new Error("사용 가능한 Gemini 모델을 찾지 못했습니다.");
  };

  // 2. 전체 문장 일괄 해석 (이미 해석된 문장은 건너뛰고 이어서 진행)
  const handleTranslateAll = async () => {
    if (!apiKey.trim()) {
      alert("Gemini API Key를 먼저 입력하세요.");
      return;
    }
    if (items.length === 0) {
      alert("먼저 PDF 또는 JSON을 불러오세요.");
      return;
    }

    setBusy(true);
    setStopRequested(false);
    const nextItems = items.map((row) => ({ ...row }));

    try {
      for (let i = 0; i < nextItems.length; i++) {
        if (stopRequested) {
          setStatus(`⏸️ 일시 정지됨 (${i}/${nextItems.length} 완료, JSON 저장 가능)`);
          break;
        }
        if (!nextItems[i].en || (nextItems[i].ko && nextItems[i].ko.trim())) continue;

        setStatus(`⚡ 전체 해석 중 (${i + 1} / ${nextItems.length})...`);
        const ko = await translateOne(nextItems[i].en);
        nextItems[i].ko = ko;

        if ((i + 1) % 3 === 0 || i === nextItems.length - 1) {
          setItems([...nextItems]);
        }
      }
      if (!stopRequested) {
        setStatus(`🎉 전체 해석 완료 (${nextItems.filter((r) => r.ko).length}/${nextItems.length}문장)`);
      }
    } catch (err) {
      setItems([...nextItems]);
      alert("일괄 해석 중단: " + err.message);
      setStatus("⚠️ 완료된 문장까지 저장되었습니다. 다시 누르면 이어서 진행됩니다.");
    } finally {
      setBusy(false);
      setStopRequested(false);
    }
  };

  // 3. JSON 저장
  const handleExportJson = () => {
    const payload = {
      title: docTitle,
      updatedAt: new Date().toISOString(),
      sentences: items
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${docTitle || "sentences"}_ko.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 4. JSON 불러오기 (배열형 / { sentences: [] } / { 제목: [] } 모두 지원)
  const handleImportJson = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        let loaded = [];
        if (Array.isArray(parsed)) {
          loaded = parsed;
        } else if (Array.isArray(parsed?.sentences)) {
          loaded = parsed.sentences;
          if (parsed.title) setDocTitle(parsed.title);
        } else if (parsed && typeof parsed === "object") {
          const firstKey = Object.keys(parsed)[0];
          if (firstKey && Array.isArray(parsed[firstKey])) {
            loaded = parsed[firstKey];
            setDocTitle(firstKey);
          }
        }

        if (!Array.isArray(loaded) || loaded.length === 0) {
          alert("문장 배열을 찾지 못했습니다.");
          return;
        }

        setItems(loaded.map((r) => ({ en: r.en || "", ko: r.ko || "" })));
        setCurrentIdx(0);
        setStatus(`📂 ${file.name} 불러오기 완료 (${loaded.length}문장)`);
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

  const currentItem = items[currentIdx] || { en: "", ko: "" };

  return (
    <div className="min-h-screen bg-[#faf9f5] text-[#292929] p-6">
      <div className="max-w-4xl mx-auto space-y-4">
        <header className="bg-slate-900 text-white p-4 rounded-xl flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[11px] text-amber-400 font-bold">PDF Studio (app.jsx)</div>
            <h1 className="text-lg font-bold">{docTitle} ({translatedCount}/{items.length} 해석됨)</h1>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <label className="px-3 py-2 bg-amber-500 text-slate-950 font-bold rounded cursor-pointer">
              📂 PDF 불러오기
              <input type="file" accept=".pdf" onChange={handlePdfUpload} className="hidden" />
            </label>
            <button onClick={handleTranslateAll} disabled={busy} className="px-3 py-2 bg-blue-600 rounded font-bold disabled:opacity-50">
              ⚡ 전체 문장 해석
            </button>
            {busy && (
              <button onClick={() => setStopRequested(true)} className="px-3 py-2 bg-rose-600 rounded font-bold">
                ⏹ 중지
              </button>
            )}
            <button onClick={handleExportJson} disabled={items.length === 0} className="px-3 py-2 bg-emerald-700 rounded font-bold disabled:opacity-50">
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
            className="flex-1 min-w-[200px] px-3 py-1.5 rounded border bg-white"
          />
          <input
            type="text"
            value={modelName}
            onChange={(e) => setModelName(e.target.value)}
            placeholder="모델명 (예: gemini-3.5-flash-lite)"
            className="w-56 px-3 py-1.5 rounded border bg-white"
          />
          <button
            onClick={() => setViewMode(viewMode === "single" ? "list" : "single")}
            className="px-3 py-1.5 bg-slate-800 text-white rounded font-bold"
          >
            {viewMode === "single" ? "📜 전체 리스트" : "🗂️ 한 문장 보기"}
          </button>
          <button
            onClick={() => setHideKo(!hideKo)}
            className="px-3 py-1.5 bg-stone-700 text-white rounded font-bold"
          >
            {hideKo ? "👀 해석 보이기" : "🙈 해석 가리기"}
          </button>
        </div>

        {status && <div className="text-xs font-bold text-blue-800 px-1">{status}</div>}

        {items.length === 0 ? (
          <div className="bg-white border rounded-xl p-10 text-center text-sm text-slate-500">
            PDF를 불러오거나 이전에 저장한 JSON을 불러오세요.
          </div>
        ) : viewMode === "single" ? (
          <div className="space-y-3">
            <div className="flex justify-between items-center text-xs font-bold">
              <span>Sentence {currentIdx + 1} / {items.length}</span>
              <div className="flex gap-2">
                <button disabled={currentIdx === 0} onClick={() => setCurrentIdx((i) => i - 1)} className="px-3 py-1.5 bg-white border rounded disabled:opacity-40">
                  ◀ 이전
                </button>
                <button disabled={currentIdx >= items.length - 1} onClick={() => setCurrentIdx((i) => i + 1)} className="px-3 py-1.5 bg-slate-900 text-white rounded disabled:opacity-40">
                  다음 ▶
                </button>
              </div>
            </div>
            <div className="bg-white border rounded-xl p-6 space-y-4">
              <div className="flex justify-between items-center border-b pb-2">
                <span className="font-bold">#{String(currentIdx + 1).padStart(2, "0")}</span>
                {currentItem.en && (
                  <button onClick={() => speak(currentItem.en)} className="px-2.5 py-1 bg-amber-100 text-amber-900 rounded text-xs font-bold">
                    🔊 발음 듣기
                  </button>
                )}
              </div>
              <p className="text-[15pt] leading-relaxed">{currentItem.en}</p>
              <p className={`p-4 bg-stone-50 border-l-4 border-stone-800 rounded text-[14pt] leading-relaxed ${hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""}`}>
                {currentItem.ko || "(아직 해석 없음)"}
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {items.map((row, idx) => (
              <div key={idx} className="bg-white border rounded-xl p-5 space-y-3">
                <div className="flex justify-between items-center text-xs font-bold text-slate-600">
                  <span>Sentence {String(idx + 1).padStart(2, "0")}</span>
                  {row.en && (
                    <button onClick={() => speak(row.en)} className="px-2 py-1 bg-amber-100 text-amber-900 rounded">
                      🔊 발음
                    </button>
                  )}
                </div>
                <p className="text-[14pt] leading-relaxed">{row.en}</p>
                <p className={`p-3 bg-stone-50 border-l-4 border-stone-800 rounded text-[13.5pt] leading-relaxed ${hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""}`}>
                  {row.ko || "(아직 해석 없음)"}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
