const { useState, useEffect, useMemo, useRef } = React;

const MODEL_CANDIDATES = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-flash-latest"
];

const hasKorean = (str) => /[가-힣]/.test(str || "");

const cleanExtractedText = (text) =>
  (text || "")
    .replace(/\b([A-Za-z])\s+([A-Za-z]{1,2})\b/g, (m, a, b) =>
      ["a", "i"].includes(a.toLowerCase()) ? m : a + b
    )
    .replace(/\s+/g, " ")
    .trim();

const splitSentences = (text) => {
  const cleaned = cleanExtractedText(text);
  if (!cleaned) return [];
  return cleaned
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
};

const pairSentences = (raw) => {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    if (!hasKorean(cur)) {
      const next = raw[i + 1] || "";
      if (hasKorean(next)) {
        out.push({ en: cur, ko: next, commentary: null });
        i += 1;
      } else {
        out.push({ en: cur, ko: "", commentary: null });
      }
    } else {
      out.push({ en: "", ko: cur, commentary: null });
    }
  }
  return out;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function App() {
  const [docTitle, setDocTitle] = useState(() => localStorage.getItem("pv_doc") || "document");
  const [items, setItems] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pv_items") || "[]");
    } catch {
      return [];
    }
  });
  const [bookmarks, setBookmarks] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pv_bookmarks") || "{}");
    } catch {
      return {};
    }
  });

  const [idx, setIdx] = useState(0);
  const [mode, setMode] = useState("single"); // "single" | "list"
  const [hideKo, setHideKo] = useState(false);

  const [jumpInput, setJumpInput] = useState("");
  const [bookmarkInput, setBookmarkInput] = useState("");

  const [apiKey, setApiKey] = useState(() => localStorage.getItem("pv_api_key") || "");
  const [modelName, setModelName] = useState(() => localStorage.getItem("pv_model") || MODEL_CANDIDATES[0]);

  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [translatingIdx, setTranslatingIdx] = useState(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const stopRef = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem("pv_doc", docTitle);
      localStorage.setItem("pv_items", JSON.stringify(items));
    } catch {}
  }, [docTitle, items]);

  useEffect(() => {
    try {
      localStorage.setItem("pv_bookmarks", JSON.stringify(bookmarks));
    } catch {}
  }, [bookmarks]);

  useEffect(() => {
    localStorage.setItem("pv_api_key", apiKey);
  }, [apiKey]);

  useEffect(() => {
    localStorage.setItem("pv_model", modelName);
  }, [modelName]);

  const doneCount = useMemo(
    () => items.filter((r) => r && r.ko && r.ko.trim()).length,
    [items]
  );

  const savedBookmarkIdx = bookmarks[docTitle]?.idx ?? 0;

  const moveToSentence = (targetIdx) => {
    if (!items.length) return;
    const clamped = Math.min(Math.max(0, targetIdx), items.length - 1);
    setIdx(clamped);
    if (mode === "list") {
      setTimeout(() => {
        document
          .getElementById(`sentence-${clamped}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 50);
    }
  };

  const handleJumpToSentence = (e) => {
    e?.preventDefault();
    if (!items.length) return;
    const num = parseInt(jumpInput, 10);
    if (isNaN(num) || num < 1 || num > items.length) {
      return alert(`1부터 ${items.length} 사이의 문장 번호를 입력하세요.`);
    }
    moveToSentence(num - 1);
    setStatus(`🔎 ${num}번 문장으로 이동했습니다.`);
    setJumpInput("");
  };

  const handleSetBookmark = (e) => {
    e?.preventDefault();
    if (!items.length) return;
    const num = bookmarkInput.trim() === "" ? idx + 1 : parseInt(bookmarkInput, 10);
    if (isNaN(num) || num < 1 || num > items.length) {
      return alert(`1부터 ${items.length} 사이의 번호를 입력하세요.`);
    }
    setBookmarks((prev) => ({
      ...prev,
      [docTitle]: { idx: num - 1, updatedAt: new Date().toISOString() }
    }));
    setStatus(`📌 ${num}번 문장을 책갈피로 지정했습니다.`);
    setBookmarkInput("");
  };

  const callGeminiText = async (promptText) => {
    const candidates = [modelName.trim(), ...MODEL_CANDIDATES].filter(
      (v, i, a) => v && a.indexOf(v) === i
    );
    let lastErr = null;

    for (const model of candidates) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (stopRef.current) throw new Error("사용자에 의해 중지되었습니다.");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 35000);

        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: controller.signal,
              body: JSON.stringify({
                contents: [{ parts: [{ text: promptText }] }],
                generationConfig: { temperature: 0.25 }
              })
            }
          );
          clearTimeout(timer);

          const data = await res.json();
          if (data.error) {
            const msg = data.error.message || "";
            const lower = msg.toLowerCase();
            lastErr = new Error(`[${model}] ${msg}`);
            if (
              res.status === 404 ||
              lower.includes("no longer available") ||
              lower.includes("not found") ||
              lower.includes("per day") ||
              lower.includes("limit: 20")
            ) {
              break;
            }
            if (res.status === 429 || res.status === 503 || lower.includes("high demand")) {
              await sleep(6000);
              continue;
            }
            throw lastErr;
          }

          return (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
        } catch (err) {
          clearTimeout(timer);
          lastErr = err.name === "AbortError" ? new Error(`[${model}] 응답 시간 초과`) : err;
          await sleep(2000);
        }
      }
    }
    throw lastErr || new Error("사용 가능한 Gemini 모델을 찾지 못했습니다.");
  };

  const handlePdfUpload = async (e) => {
    const file = e.target.files?.[0];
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
        setStatus(`⏳ 페이지 추출 중 (${p} / ${pdf.numPages})`);
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        fullText += content.items.map((it) => it.str).join(" ") + "\n";
      }
      const paired = pairSentences(splitSentences(fullText));
      const cleanTitle = file.name.replace(/\.pdf$/i, "");
      setDocTitle(cleanTitle);
      setItems(paired);
      const bm = bookmarks[cleanTitle]?.idx;
      setIdx(typeof bm === "number" && bm < paired.length ? bm : 0);
      setStatus(`✅ ${paired.length}문장 추출 완료`);
    } catch (err) {
      alert("PDF 로딩 오류: " + err.message);
      setStatus("");
    } finally {
      setBusy(false);
    }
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
        next[i].ko = await callGeminiText(
          `다음 문장을 자연스러운 한국어로만 번역하세요. 설명이나 따옴표 없이 번역문만 출력:\n\n${next[i].en}`
        );

        if (i % 1 === 0 || i === next.length - 1) {
          setItems([...next]);
        }
        await sleep(1200);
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

  const handleTranslateOne = async (targetIdx) => {
    const row = items[targetIdx];
    if (!row?.en) return;
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");

    setTranslatingIdx(targetIdx);
    stopRef.current = false;
    setStatus(`🌐 ${targetIdx + 1}번 문장 번역 중...`);
    try {
      const translated = await callGeminiText(
        `다음 문장을 자연스러운 한국어로만 번역하세요. 설명이나 따옴표 없이 번역문만 출력:\n\n${row.en}`
      );
      setItems((prev) =>
        prev.map((item, i) => (i === targetIdx ? { ...item, ko: translated } : item))
      );
      setStatus(`✅ ${targetIdx + 1}번 문장 번역 완료`);
    } catch (err) {
      alert("개별 번역 오류: " + err.message);
      setStatus(`⚠️ ${targetIdx + 1}번 문장 번역 실패: ${err.message}`);
    } finally {
      setTranslatingIdx(null);
    }
  };

  const handleGenerateCommentary = async (targetIdx) => {
    const row = items[targetIdx];
    if (!row?.en) return;
    if (!apiKey.trim()) return alert("Gemini API Key를 입력하세요.");

    setLoadingNote(true);
    try {
      const prompt = [
        "다음 문장의 한국어 해석 아래에 붙일 짧은 해설을 JSON 객체로만 출력하세요.",
        "키: bible(연관 성경/상징), philosophy(철학·의식 관점), gann(주기·시간·각도·반복 패턴 관점의 연구 메모, 없으면 빈 문자열).",
        `원문: ${row.en}`,
        `해석: ${row.ko || ""}`
      ].join("\n");

      const raw = await callGeminiText(prompt);
      const cleaned = raw.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
      let parsed = {};
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        parsed = { philosophy: cleaned };
      }

      setItems((prev) =>
        prev.map((item, i) =>
          i === targetIdx
            ? {
                ...item,
                commentary: {
                  bible: parsed.bible || "",
                  philosophy: parsed.philosophy || "",
                  gann: parsed.gann || ""
                }
              }
            : item
        )
      );
    } catch (err) {
      alert("해설 생성 오류: " + err.message);
    } finally {
      setLoadingNote(false);
    }
  };

  const handleExportJson = () => {
    const payload = {
      docTitle,
      bookmarkIdx: savedBookmarkIdx,
      savedAt: new Date().toISOString(),
      sentences: items
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8"
    });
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

        const loadedTitle = parsed?.docTitle || parsed?.title || file.name.replace(/\.json$/i, "");
        const normalized = arr.map((r) => ({
          en: r.en || "",
          ko: r.ko || "",
          commentary: r.commentary || null
        }));

        setDocTitle(loadedTitle);
        setItems(normalized);

        const bmIdx =
          typeof parsed?.bookmarkIdx === "number"
            ? parsed.bookmarkIdx
            : bookmarks[loadedTitle]?.idx ?? 0;
        const safeBm = Math.min(Math.max(0, bmIdx), normalized.length - 1);

        setBookmarks((prev) => ({
          ...prev,
          [loadedTitle]: { idx: safeBm, updatedAt: new Date().toISOString() }
        }));
        setIdx(safeBm);
        setStatus(`📂 ${file.name} 불러오기 완료 (${normalized.length}문장)`);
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

  const cur = items[idx] || { en: "", ko: "", commentary: null };

  const renderCommentaryBox = (row, rowIdx) => (
    <div className="pt-4 mt-4 border-t border-stone-200 text-[15px] leading-[1.65] space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-stone-700">해설 (성경 · 철학 · Gann)</span>
        <button
          onClick={() => handleGenerateCommentary(rowIdx)}
          disabled={loadingNote || !row.en}
          className="px-2.5 py-1 bg-stone-800 hover:bg-stone-700 text-white rounded font-bold disabled:opacity-50"
        >
          {loadingNote && rowIdx === idx ? "⏳ 생성 중..." : "✨ 이 문장 해설"}
        </button>
      </div>
      {row.commentary ? (
        <div className="space-y-1 text-stone-700 leading-relaxed">
          {row.commentary.bible && <div><b>성경:</b> {row.commentary.bible}</div>}
          {row.commentary.philosophy && <div><b>철학:</b> {row.commentary.philosophy}</div>}
          {row.commentary.gann && <div><b>Gann 메모:</b> {row.commentary.gann}</div>}
        </div>
      ) : (
        <div className="text-stone-400">아직 생성된 해설이 없습니다.</div>
      )}
    </div>
  );

  return (
    <div className="min-h-screen p-6 max-w-4xl mx-auto space-y-4">
      <header className="bg-slate-900 text-white p-4 rounded-xl flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[11px] text-amber-400 font-bold">pdf_viewer</div>
          <h1 className="text-lg font-bold">
            {docTitle} ({doneCount}/{items.length} 해석됨)
          </h1>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <label className="px-3 py-2 bg-amber-500 text-slate-950 font-bold rounded cursor-pointer">
            📂 PDF 불러오기
            <input type="file" accept=".pdf" onChange={handlePdfUpload} className="hidden" />
          </label>
          <button
            onClick={handleTranslateAll}
            disabled={busy || translatingIdx !== null}
            className="px-3 py-2 bg-blue-600 rounded font-bold disabled:opacity-50"
          >
            ⚡ 전체 해석
          </button>
          {busy && (
            <button
              onClick={() => {
                stopRef.current = true;
              }}
              className="px-3 py-2 bg-rose-600 rounded font-bold"
            >
              ⏹ 중지
            </button>
          )}
          <button
            onClick={handleExportJson}
            disabled={!items.length}
            className="px-3 py-2 bg-emerald-700 rounded font-bold disabled:opacity-50"
          >
            💾 JSON 저장
          </button>
          <label className="px-3 py-2 bg-indigo-700 rounded font-bold cursor-pointer">
            📥 JSON 불러오기
            <input type="file" accept=".json" onChange={handleImportJson} className="hidden" />
          </label>
        </div>
      </header>

      <div className="bg-amber-50 border border-amber-200 p-3 rounded-xl space-y-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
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
          <button
            onClick={() => setMode(mode === "single" ? "list" : "single")}
            className="px-3 py-1.5 bg-slate-800 text-white rounded font-bold"
          >
            {mode === "single" ? "📜 전체 리스트" : "🗂️ 한 문장 보기"}
          </button>
          <button
            onClick={() => setHideKo(!hideKo)}
            className="px-3 py-1.5 bg-stone-700 text-white rounded font-bold"
          >
            {hideKo ? "👀 해석 보이기" : "🙈 해석 가리기"}
          </button>
        </div>

        {items.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-amber-200/80">
            <button
              onClick={() => moveToSentence(savedBookmarkIdx)}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded font-bold"
            >
              📌 책갈피 이동 ({savedBookmarkIdx + 1}번)
            </button>

            <form onSubmit={handleSetBookmark} className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={items.length}
                value={bookmarkInput}
                onChange={(e) => setBookmarkInput(e.target.value)}
                placeholder={`책갈피 번호 (현재 ${idx + 1})`}
                className="w-36 px-2.5 py-1.5 rounded border bg-white"
              />
              <button
                type="submit"
                className="px-2.5 py-1.5 bg-amber-800 hover:bg-amber-900 text-white rounded font-bold"
              >
                📌 지정
              </button>
            </form>

            <form onSubmit={handleJumpToSentence} className="flex items-center gap-1 ml-auto">
              <input
                type="number"
                min={1}
                max={items.length}
                value={jumpInput}
                onChange={(e) => setJumpInput(e.target.value)}
                placeholder={`이동할 번호 (1~${items.length})`}
                className="w-36 px-2.5 py-1.5 rounded border bg-white"
              />
              <button
                type="submit"
                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded font-bold"
              >
                이동
              </button>
            </form>
          </div>
        )}
      </div>

      {status && <div className="text-xs font-bold text-blue-800">{status}</div>}

      {!items.length ? (
        <div className="bg-white border rounded-xl p-10 text-center text-sm text-slate-500">
          PDF를 열거나 저장해 둔 JSON을 불러오세요.
        </div>
      ) : mode === "single" ? (
        <div className="space-y-3">
          <div className="flex justify-between items-center text-xs font-bold">
            <span>
              {idx + 1} / {items.length}
            </span>
            <div className="flex gap-2">
              <button
                disabled={idx === 0}
                onClick={() => setIdx((i) => i - 1)}
                className="px-3 py-1.5 bg-white border rounded disabled:opacity-40"
              >
                ◀ 이전
              </button>
              <button
                disabled={idx >= items.length - 1}
                onClick={() => setIdx((i) => i + 1)}
                className="px-3 py-1.5 bg-slate-900 text-white rounded disabled:opacity-40"
              >
                다음 ▶
              </button>
            </div>
          </div>
          <div className="bg-white border rounded-xl p-6 space-y-4">
            <div className="flex justify-between items-center border-b pb-2">
              <span className="font-bold">Sentence {String(idx + 1).padStart(2, "0")}</span>
              {cur.en && (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => handleTranslateOne(idx)}
                    disabled={busy || translatingIdx !== null}
                    className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded text-xs font-bold disabled:opacity-50"
                  >
                    {translatingIdx === idx
                      ? "⏳ 번역 중..."
                      : cur.ko?.trim()
                      ? "🔄 재번역"
                      : "🌐 이 문장 번역"}
                  </button>
                  <button
                    onClick={() => speak(cur.en)}
                    className="px-2.5 py-1 bg-amber-100 text-amber-900 rounded text-xs font-bold"
                  >
                    🔊 발음
                  </button>
                </div>
              )}
            </div>
            <p className="text-[15pt] leading-relaxed">{cur.en}</p>
            <div className="p-4 bg-stone-50 border-l-4 border-stone-800 rounded">
              <p
                className={`text-[14pt] leading-relaxed ${
                  hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""
                }`}
              >
                {cur.ko || "(해석 없음)"}
              </p>
              {renderCommentaryBox(cur, idx)}
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((row, i) => (
            <div
              key={i}
              id={`sentence-${i}`}
              className={`bg-white border rounded-xl p-5 space-y-3 ${
                i === idx ? "ring-2 ring-amber-400" : ""
              }`}
            >
              <div className="flex justify-between items-center text-xs font-bold text-slate-600">
                <span>Sentence {String(i + 1).padStart(2, "0")}</span>
                {row.en && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleTranslateOne(i)}
                      disabled={busy || translatingIdx !== null}
                      className="px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded disabled:opacity-50"
                    >
                      {translatingIdx === i
                        ? "⏳ 번역 중..."
                        : row.ko?.trim()
                        ? "🔄 재번역"
                        : "🌐 번역"}
                    </button>
                    <button
                      onClick={() => speak(row.en)}
                      className="px-2 py-1 bg-amber-100 text-amber-900 rounded"
                    >
                      🔊 발음
                    </button>
                  </div>
                )}
              </div>
              <p className="text-[14pt] leading-relaxed">{row.en}</p>
              <div className="p-3 bg-stone-50 border-l-4 border-stone-800 rounded">
                <p
                  className={`text-[13.5pt] leading-relaxed ${
                    hideKo ? "blur-sm hover:blur-none transition cursor-pointer" : ""
                  }`}
                >
                  {row.ko || "(해석 없음)"}
                </p>
                {renderCommentaryBox(row, i)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
