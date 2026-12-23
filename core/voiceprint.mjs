// JarvisVoice 核心：聲紋過濾——只轉寫使用者自己的聲音（咖啡店裡別人講話、影片的聲音不轉寫、不貼）。
// 聲紋（speaker embedding）由呼叫端算（Mac 用 sherpa-onnx 的 CAM++ 中文模型），這裡只放比對規則：錄樣本、判斷、越用越準。
//
// 聲紋在背景自己學，沒有「建立聲紋」這一步（10/26 使用者定：整個是自動化的流程，一開始沒有建立聲紋）：
//   開了就照常轉寫，前面講的話順便當樣本（還沒學好時每句都放行），學夠了自動開始擋別人的聲音。
//   所以核心不給「還要講幾秒」：各 App 不顯示建立中、進度，也不另外做錄樣本的畫面；畫面只在擋掉別人的話時說一聲。
//
// 10/19 實測（CAM++ zh-cn、使用者自己的錄音 208 段、別人 234 段）：
//   - 同一支麥克風：自己對樣本 5%～95% 是 0.26～0.78，別人最高 0.27。
//   - 同一個地方錄樣本、同一個地方用（咖啡店）：自己的短句「你好，你好，你好」0.75、「哎呀，累」0.77，別人的「發言」0.24、雜音 0.20～0.31。
//   - 換了麥克風，自己只剩 0.2～0.4：樣本要用同一支麥克風錄（Mac 用平常收音的那支，第一次開就從講話裡錄；CubeLV 每支麥克風各一份）。
//   - 旁邊有人講話（別人音量是自己的 1/3～1/2）：門檻 0.3 自己被擋 9～16%。
//
// 手機不裝模型（CubeLV、平行驗收）：聲紋由轉寫的後端算（同一個 CAM++ 模型），規則照樣在這裡、跑在前端——
// 前端把 gate()（參考聲紋＋門檻）交給後端，後端每句照 passesGate 擋；每句的聲紋送回前端，由 createRemoteVoiceprint 記樣本、越用越準。
// 計劃：CubeLV cubelv_docs/計劃/2026-10-19_只聽我的聲音_後端聲紋.md
//
// 門檻長句 0.3、短句 0.4 打底，同一場講話裡跟著你的分數往上提（10/19，CubeLV cubelv_docs 計劃/2026-10-19_聲紋門檻依個人自動調.md）：
//   - 同一場（10 分鐘內）很確定是你的長句（0.5 以上）滿 3 句後，門檻＝最近 5 句分數的中位數 − 0.45，夾在 [0.3, 0.5]；短句門檻＝max(0.4, 這個門檻)。
//     漏網的旁人（0.3～0.47）不記：箱子手機實測背景有人講話時你的分數掉到 0.74，漏網的 fangjun 0.36 一記進來門檻就一路往下掉。
//     換了地方、隔了一陣子再講，頭幾句照樣用 0.3，換環境分數整段掉下來也不會被卡住。
//   - 為什麼：同一場裡你的分數很穩（Mac 10/19 下午真的有字的長句 0.65～0.90、短句 0.58～0.79），聲音像你的旁人在 0.3～0.47，
//     固定 0.3 擋不住；門檻跟著你這場的分數走就擋得住。
//   - Mac 10/19 下午實際紀錄：放行的長句裡 0.32～0.40、短句 0.40～0.50 那幾句轉出來都是空的（爆音、雜音）。照這條重算，多擋的只有一句 0.32 的空句，有字的句子一句都不會多擋。
//   - 箱子模擬（Mac 那批 10 段錄音，有內容的本人句子）：本人被擋不變（長句 2.8%，被擋的是很小聲含糊、夾店員聲音那幾句），
//     雷軍講話中穿插劉德華、fangjun（同一批錄音條件、聲音像）通過 38.5% → 7.7%。
//   - 10/19 也試過：放寬到 0.2／0.05（同場旁人大多會過）、依個人往上調（比對群、跨場次的分數，換場次本人被擋變多），都不採用。
//
// 接著講的短句（continuationGate）：上一句判過是你，停不到 2 秒又講了一小段（句尾、補一兩個字），這句照長句的門檻判。
//   講話中間停超過 0.85 秒就斷成一句（core/turns.mjs），句尾常被切成單獨的短句；短句只有一兩秒，聲紋本來就不準，
//   單獨用短句門檻判，句尾就被當成別人略過（實測本人 0.2～1.2 秒的句尾 0.32～0.40，前面那句 0.33～0.62 都放行）。
//   單獨冒出來的雜音、旁人的短話照樣用短句門檻；上一句被擋、還沒判完、停太久都不算接著講。
//
// 「這是我的話」（confirm）：被擋掉的那句，使用者說是他講的（App 聽寫列、錄影列的按鈕，那句的字另外補回去，見 core/transcription.mjs 的 claim）：
//   這句加進「最近的聲音」，這一場（10 分鐘）的門檻不高過這句的分數減 0.05，長句短句都是，但不低於打底 0.3（旁人最高 0.27）。
//   錄好的樣本不動：按的那句只是這一場、這個環境的聲音，拿它當全部的樣本，換一場（環境、講話方式不同）就整段對不上。
//   樣本真的學錯了（學到旁人的聲音）到偏好設定重錄。

export const VOICEPRINT_THRESHOLD = 0.3;
export const VOICEPRINT_MIN_SECONDS = 1.5; // 比這短的句子用 VOICEPRINT_SHORT_THRESHOLD
export const VOICEPRINT_SHORT_THRESHOLD = 0.4;
export const CONTINUE_GAP_MS = 2000; // 接著講：上一句講完到這句開口不到這麼久
// 錄樣本要收到這麼多秒的講話：實測 3 秒自己被擋 19%、5～10 秒約 1 成、10 秒以上沒有再變好
export const ENROLL_SECONDS = 10;
const ENROLL_MIN_TURN = 1; // 錄樣本只收 1 秒以上的句子
const ENROLL_CLUSTER = 0.45; // 錄樣本時，跟大多數句子像到這個程度才算同一個人（混進來的別人剔除）
// 很確定是你：跟參考聲紋像到這個程度。這一場的門檻跟著這種長句的分數走（SESSION_*）；
// Mac 講話中音量沒過門檻、靠語音模型撐著的那 2 秒也要到這個分數才算是你在講（core/turns.mjs 的 confirm）
export const VOICEPRINT_SURE = 0.5;
// 越用越準：2 秒以上、跟錄好的樣本（anchor）像到 0.6 以上的句子加進「最近的聲音」，聲音隨環境、時間變也跟得上。
// 用錄好的樣本當準：參考聲紋含最近的聲音，拿它挑要收的句子，混進一段店裡的環境聲參考就往那邊偏，同樣的聲音分數跟著變高、
// 又被收進來，越收越偏（實錄：最近的聲音跟錄好的樣本只剩 0.33～0.41，沒有字的環境聲跟參考 0.75～0.87，一直被當成你）。
// 0.6：店裡的環境聲、旁人跟錄好的樣本最高 0.52；你錄好的樣本彼此之間中位數 0.65
const ADAPT_ANCHOR = 0.6;
const ADAPT_SECONDS = 2;
const ADAPT_KEEP = 10;
const SESSION_MS = 10 * 60 * 1000; // 同一場：最近 10 分鐘內很確定是你的長句（VOICEPRINT_SURE 以上）
const SESSION_MIN = 3; // 滿這麼多句才跟著這場的分數走
const SESSION_KEEP = 5; // 看最近這麼多句的中位數
const SESSION_DELTA = 0.45; // 門檻＝中位數減這麼多
const SESSION_CAP = 0.5;
const CLAIM_MARGIN = 0.05; // 「這是我的話」：這一場的門檻不高過那句的分數減這麼多
// 後端算聲紋用的模型（sherpa-onnx 3dspeaker_speech_campplus_sv_zh-cn_16k-common）與算法：開線時跟後端講要這一版（voiceprint.config 的 model），
// 存檔記著，跟這裡不一樣就重錄。@2：App 開麥克風拿原始聲音（關掉瀏覽器的降噪、自動增益、回音消除），
// 後端 24 kHz 先濾掉 8 kHz 以上再轉 16 kHz（跟 JarvisVoice Mac 同一個轉法）。同一個人每一場聽起來一樣，分數才不會一場高一場低
export const REMOTE_VOICEPRINT_MODEL = 'campplus-zh-cn-16k-common@2';

export function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Array.from(v, (x) => x / n);
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

// 幾個聲紋的平均（照秒數加權），再正規化
export function meanVector(items) {
  if (!items.length) return null;
  const m = new Array(items[0].v.length).fill(0);
  for (const { v, sec = 1 } of items) v.forEach((x, i) => { m[i] += x * sec; });
  return normalize(m);
}

// 錄樣本收到的幾句裡，挑彼此最像的那群：先找跟其他句子平均最像的那句，再留下跟它那群夠像的
export function pickEnrollment(items) {
  if (items.length < 2) return items;
  let best = items[0];
  let bestScore = -Infinity;
  for (const a of items) {
    const score = items.reduce((s, b) => s + (a === b ? 0 : cosine(a.v, b.v) * b.sec), 0);
    if (score > bestScore) { bestScore = score; best = a; }
  }
  const near = items.filter((x) => x === best || cosine(x.v, best.v) >= ENROLL_CLUSTER);
  const center = meanVector(near);
  return items.filter((x) => cosine(x.v, center) >= ENROLL_CLUSTER);
}

// 接著講的短句這句要用的擋法：短句門檻換成長句的（規則見檔頭）；不是接著講的短句回 null，照原本的擋法。
// previous：序號緊接在這句前面那句判過的結果 { pass, endMs }，還沒判完是 null；startMs、endMs 跟句子的時間同一個起點
export function continuationGate(gate, { seconds, startMs, previous }) {
  if (!gate || !(seconds < gate.minSeconds) || !(gate.shortThreshold > gate.threshold)) return null;
  if (!previous?.pass || !(startMs - previous.endMs <= CONTINUE_GAP_MS)) return null;
  return { ...gate, shortThreshold: gate.threshold };
}

// 後端照這條擋（CubeLV ai_prompt、平行驗收 control 各寫一份同樣的判斷）：沒有擋法（還在錄樣本）、算不出聲紋都放行；
// 短句用短句的門檻。跟 judge() 的放不放行一樣。
export function passesGate(gate, score, sec) {
  if (!gate || score === null || score === undefined) return true;
  return score >= (sec < gate.minSeconds ? gate.shortThreshold : gate.threshold);
}

// state：{ enrolled: [聲紋], recent: [聲紋], pending: [{ v, sec }], session: [{ at, score }] }（存檔用，聲紋是一般陣列）
// threshold、shortThreshold 是打底的門檻；這一場實際用多少看 threshold()、gate()。now 給測試換時鐘。
export function createVoiceprint({ state = {}, threshold = VOICEPRINT_THRESHOLD, minSeconds = VOICEPRINT_MIN_SECONDS, shortThreshold = VOICEPRINT_SHORT_THRESHOLD, now = () => Date.now() } = {}) {
  let enrolled = state.enrolled ?? [];
  let recent = state.recent ?? [];
  let pending = state.pending ?? [];
  let session = state.session ?? [];
  let claims = state.claims ?? []; // 這一場你說「這是我的話」的那幾句的分數：門檻不高過它
  const enrolledMean = () => meanVector(enrolled.map((v) => ({ v, sec: 1 })));
  let anchor = enrolledMean(); // 錄好的樣本的平均：最近的聲音收哪些句子看它（ADAPT_ANCHOR）
  // 存檔裡的最近的聲音只留跟錄好的樣本像的：學偏的、按「這是我的話」加的別的場合的聲音，讀回時不留
  recent = recent.filter((v) => anchor && cosine(normalize(v), anchor) >= ADAPT_ANCHOR);
  let ref = null;
  // 「這是我的話」壓住的門檻：10 分鐘內按過的句子裡最低的分數 − 0.05，不低於打底；沒按過是 Infinity
  const claimCap = () => {
    const t = now();
    const scores = claims.filter((x) => t - x.at <= SESSION_MS).map((x) => x.score);
    return scores.length ? Math.max(threshold, Math.min(...scores) - CLAIM_MARGIN) : Infinity;
  };
  // 這一場的長句門檻：10 分鐘內很確定是你的長句滿 3 句，最近 5 句的中位數 − 0.45，夾在 [threshold, 0.5]；按過「這是我的話」就不高過那句
  const current = () => {
    const t = now();
    const scores = session.filter((x) => t - x.at <= SESSION_MS).slice(-SESSION_KEEP).map((x) => x.score).sort((a, b) => a - b);
    const raised = scores.length < SESSION_MIN
      ? threshold
      : Math.min(Math.max(SESSION_CAP, threshold), Math.max(threshold, scores[Math.floor(scores.length / 2)] - SESSION_DELTA));
    return Math.min(raised, claimCap());
  };
  const currentShort = () => Math.max(Math.min(shortThreshold, claimCap()), current());
  const refresh = () => {
    anchor = enrolledMean();
    ref = meanVector([...enrolled.map((v) => ({ v, sec: 2 })), ...recent.map((v) => ({ v, sec: 1 }))]);
  };
  refresh();
  const pendingSeconds = () => pending.reduce((s, x) => s + x.sec, 0);
  // 錄樣本：收 1 秒以上的句子，湊滿 10 秒（3 句以上）就挑彼此最像的那群當樣本
  const collect = (v, sec) => {
    if (sec >= ENROLL_MIN_TURN) pending.push({ v: Array.from(v), sec });
    if (pendingSeconds() >= ENROLL_SECONDS && pending.length >= 3) {
      const picked = pickEnrollment(pending);
      if (picked.reduce((s, x) => s + x.sec, 0) >= ENROLL_SECONDS * 0.6) {
        enrolled = picked.map((x) => x.v);
        pending = [];
        refresh();
        return { pass: true, verdict: 'enrolled', score: 1, kept: picked.length };
      }
      pending = picked; // 太多句不像同一個人：只留像的那群，繼續收
    }
    return { pass: true, verdict: 'enrolling', score: null };
  };

  return {
    enrolled: () => enrolled.length > 0,
    // 一句講完：v 是這句的聲紋（正規化過），sec 是秒數。回傳 { pass, verdict, score }
    //   verdict：enrolling（還在錄樣本，照常轉寫）、enrolled（這句湊滿樣本）、short（短句，用短句的門檻放行）、mine、other
    // dryRun：只看不記（講到一半停頓時先比一下，不把半句算進樣本、不加進最近的聲音）
    judge(v, sec, { dryRun = false } = {}) {
      if (dryRun) {
        if (!enrolled.length) return { pass: true, verdict: 'enrolling', score: null };
        const score = cosine(v, ref);
        const th = sec < minSeconds ? currentShort() : current();
        if (score < th) return { pass: false, verdict: 'other', score };
        return { pass: true, verdict: sec < minSeconds ? 'short' : 'mine', score };
      }
      if (!enrolled.length) return collect(v, sec);
      const score = cosine(v, ref);
      if (sec < minSeconds) { const th = currentShort(); return { pass: score >= th, verdict: score >= th ? 'short' : 'other', score }; }
      if (score < current()) return { pass: false, verdict: 'other', score };
      // 這一場：很確定是你的長句（0.5 以上）分數記下來，門檻跟著走。漏網的旁人（0.3～0.47）不記，不會把門檻往下拉
      if (score >= VOICEPRINT_SURE) session = [...session.filter((x) => now() - x.at <= SESSION_MS), { at: now(), score: Math.round(score * 1e4) / 1e4 }].slice(-SESSION_KEEP);
      // 越用越準：2 秒以上、跟錄好的樣本像到 0.6 以上的句子加進「最近的聲音」（規則見 ADAPT_ANCHOR）
      if (sec >= ADAPT_SECONDS && cosine(v, anchor) >= ADAPT_ANCHOR) {
        recent = [...recent, Array.from(v)].slice(-ADAPT_KEEP);
        refresh();
      }
      return { pass: true, verdict: 'mine', score };
    },
    // 「這是我的話」：被擋掉的那句（v、秒數、當時跟參考聲紋的分數）使用者說是他講的（規則見檔頭）
    confirm(v, sec, score) {
      if (!enrolled.length) { collect(v, sec); return; }
      recent = [...recent, Array.from(v)].slice(-ADAPT_KEEP);
      refresh();
      if (score === null || score === undefined) return;
      claims = [...claims.filter((x) => now() - x.at <= SESSION_MS), { at: now(), score: Math.round(score * 1e4) / 1e4 }];
    },
    // 這一場的長句門檻
    threshold: current,
    // v 跟參考聲紋的分數；還在錄樣本是 null
    score: (v) => (enrolled.length ? cosine(v, ref) : null),
    // 給後端的擋法：參考聲紋（樣本＋最近的聲音的平均）與這一場的門檻；還在錄樣本是 null。參考聲紋變了才會換成新的陣列
    gate: () => (enrolled.length ? { reference: ref, threshold: current(), shortThreshold: currentShort(), minSeconds } : null),
    reset() {
      enrolled = [];
      recent = [];
      pending = [];
      session = [];
      claims = [];
      anchor = null;
      ref = null;
    },
    state: () => ({ enrolled, recent, pending, session, claims }),
  };
}

// createRemoteVoiceprint —— 前端用（手機不裝模型）：聲紋由轉寫的後端每句算好送回來（voiceprint.turn），這裡記樣本、越用越準、存檔。
//   store：{ load() → 存過的（沒有是 null）, save(存檔), clear() }。存哪由各 app 決定（CubeLV：裝置本機，每個帳號、每支麥克風一份）。
//   onChange({ enrolled, pass, verdict, score })：每句判斷完（畫面只拿來說略過了幾句；還在學、剛學好都不顯示）。
//   transcription.onClaim(event)：「這是我的話」，被擋掉的那句記成你的（核心的 claim 會叫，見 core/transcription.mjs）。
//   confirmFirst：先確認是你才擋（錄影用，見下面）。
// 回傳的 transcription 交給 createSpeechTranscription／createTranscriber 的 voiceprint 選項。
//
// 先確認是你才擋（confirmFirst）：一場剛開始不擋，有一句長句（VOICEPRINT_MIN_SECONDS 以上）判出是你，才開始擋旁人。
//   擋著的時候連續 VOICEPRINT_FALLBACK_TURNS 句長句被擋、中間沒有一句長句判出是你，就當參考聲紋對不上你現在的聲音
//   （換了地方、講話的方式），這一場先不擋，擋掉的句子補回來（transcription.takeRestore，核心補回、不記成你的聲音）；
//   之後又有長句判出是你再擋。錄影時你的話被丟掉比旁人的話進逐字稿嚴重：聲紋整段對不上時（實測本人整段 0.07～0.35）一句都不丟。
//   不擋的時候後端照樣算每句的聲紋送回來，這裡照樣判、照樣學。
export const VOICEPRINT_FALLBACK_TURNS = 3;
const gateChanged = (before, after) => after?.reference !== before?.reference || after?.threshold !== before?.threshold || after?.shortThreshold !== before?.shortThreshold;

export function createRemoteVoiceprint({ store, onChange = () => {}, confirmFirst = false, ...opts }) {
  let saved = null;
  try { saved = store.load(); } catch { /* 讀不到就重錄 */ }
  const vp = createVoiceprint({ ...opts, state: saved?.model === REMOTE_VOICEPRINT_MODEL ? saved : {} });
  const round = (v) => v.map((x) => Math.round(x * 1e4) / 1e4);
  const save = () => {
    const s = vp.state();
    try {
      store.save({
        model: REMOTE_VOICEPRINT_MODEL, at: Date.now(),
        enrolled: s.enrolled.map(round), recent: s.recent.map(round), pending: s.pending.map((x) => ({ v: round(x.v), sec: x.sec })), session: s.session, claims: s.claims,
      });
    } catch { /* 存不進去：下次重錄 */ }
  };
  const clear = () => {
    vp.reset();
    try { store.clear(); } catch { /* 本來就沒有 */ }
  };
  // 先確認是你才擋：gating 是這一場現在擋不擋，rejectedRun 是擋著時連續被擋的長句數，restorePending 是有擋掉的句子要補回
  const minSeconds = opts.minSeconds ?? VOICEPRINT_MIN_SECONDS;
  let gating = !confirmFirst, rejectedRun = 0, restorePending = false;
  const config = () => (gating ? vp.gate() : null);
  return {
    enrolled: () => vp.enrolled(),
    // 重錄：刪掉存的聲紋，從接下來講的話重新錄（正在轉寫的話，呼叫端再叫 updateVoiceprint() 把新的擋法送給後端）
    reset: clear,
    transcription: {
      model: REMOTE_VOICEPRINT_MODEL,
      config,
      // 後端用的模型跟存檔的不一樣：存的聲紋比不了，重錄。回傳 true＝擋法變了，核心再送一次設定
      onReady(info) {
        if (!info?.model || info.model === REMOTE_VOICEPRINT_MODEL || !vp.enrolled()) return false;
        clear();
        return true;
      },
      // 一句的結果（後端放行或擋掉都會來）：有聲紋就記進樣本／最近的聲音／這一場的分數。回傳 true＝擋法變了（剛錄好、參考聲紋換新、這一場的門檻動了）
      onTurn(event) {
        const pass = event.pass !== false;
        // 先確認是你才擋：不擋的時候還有被擋掉的（不擋之前就送出去的句子），一樣補回
        if (confirmFirst && !gating && !pass) restorePending = true;
        if (!event.embedding?.length) {
          onChange({ enrolled: vp.enrolled(), pass, verdict: pass ? 'short' : 'other', score: event.score ?? null });
          return false;
        }
        const wasEnrolled = vp.enrolled();
        const before = vp.gate();
        const configBefore = config();
        const sessionBefore = vp.state().session;
        const r = vp.judge(normalize(event.embedding), event.seconds ?? 0);
        if (confirmFirst && (event.seconds ?? 0) >= minSeconds && vp.enrolled()) {
          if (r.verdict === 'mine') {
            gating = true;
            rejectedRun = 0;
          } else if (gating && !pass && (rejectedRun += 1) >= VOICEPRINT_FALLBACK_TURNS) {
            gating = false;
            rejectedRun = 0;
            restorePending = true;
          }
        }
        if (!wasEnrolled || gateChanged(before, vp.gate()) || vp.state().session !== sessionBefore) save();
        onChange({ enrolled: vp.enrolled(), pass, verdict: pass ? r.verdict : 'other', score: event.score ?? r.score });
        return gateChanged(configBefore, config());
      },
      // 「這是我的話」：後端擋掉的那句（它的 voiceprint.turn）使用者說是他講的，記成你的聲音（createVoiceprint().confirm）。回傳 true＝擋法變了
      onClaim(event) {
        if (!event?.embedding?.length) return false;
        const before = config();
        vp.confirm(normalize(event.embedding), event.seconds ?? 0, event.score ?? null);
        save();
        return gateChanged(before, config());
      },
      // 先確認是你才擋：剛改成不擋、擋掉的句子要補回時回 true 一次（核心補回那些句子，不記成你的聲音）
      takeRestore() {
        const restore = restorePending;
        restorePending = false;
        return restore;
      },
    },
  };
}
