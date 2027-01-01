/* RGNOON read-aloud settings — local-only preferences and speech integration.
 * Load after the existing RGNOON application script. It deliberately does not
 * add a document click listener, inspect message rows, log message text, or
 * make network calls. It replaces the app's attachMessageReadAloud hook.
 */
(function (root, makeApi) {
  if (typeof module === "object" && module.exports) module.exports = makeApi({});
  else root.RGNOONReadAloudCandidate = makeApi(root);
})(typeof globalThis === "object" ? globalThis : window, function (root) {
  "use strict";

  const STORAGE = Object.freeze({
    rate: "rgnoon.readAloud.rate",
    gender: "rgnoon.readAloud.gender",
    voice: "rgnoon.readAloud.voice"
  });
  const DEFAULT_RATE = 1;
  const RATE_MIN = 0.6;
  const RATE_MAX = 1.6;
  const GENDERS = new Set(["auto", "male", "female"]);
  const AUTO_VOICE = "auto";
  const FEMALE_HINTS = /female|woman|girl|zira|samantha|victoria|karen|moira|tessa|aria|sara|sarah|linda|hazel|heera|nora|هدى|ليلى|سارة|هند|أنثى|امرأة|نسائي/i;
  const MALE_HINTS = /male|man|boy|david|mark|daniel|alex|george|james|tom|fred|ahmed|omar|maged|حازم|أحمد|عمر|محمد|ذكر|رجل|رجالي/i;

  const hasSpeech = () => !!(root && root.window === root && "speechSynthesis" in root && "SpeechSynthesisUtterance" in root);
  const doc = () => root.document;
  const byId = id => doc()?.getElementById(id);
  const language = () => (doc()?.documentElement?.lang === "en" || byId("socialLanguage")?.value === "en") ? "en" : "ar";
  const label = (stop) => language() === "en" ? (stop ? "Stop reading" : "Read aloud") : (stop ? "إيقاف القراءة" : "اقرأ لي");
  const t = (ar, en) => language() === "en" ? en : ar;

  function readStorage(key, fallback) {
    try { return root.localStorage?.getItem(key) ?? fallback; } catch (_) { return fallback; }
  }
  function writeStorage(key, value) {
    try { root.localStorage?.setItem(key, value); } catch (_) { /* best effort, never block reading */ }
  }
  function clampRate(value) {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? Math.min(RATE_MAX, Math.max(RATE_MIN, n)) : DEFAULT_RATE;
  }
  function rateValue() {
    const value = clampRate(readStorage(STORAGE.rate, DEFAULT_RATE));
    if (String(value) !== String(readStorage(STORAGE.rate, ""))) writeStorage(STORAGE.rate, String(value));
    return value;
  }
  function genderValue(value = readStorage(STORAGE.gender, "auto")) {
    return GENDERS.has(value) ? value : "auto";
  }
  function voiceValue(value, available) {
    if (value === AUTO_VOICE) return AUTO_VOICE;
    return Array.isArray(available) && available.some(v => v?.voiceURI === value) ? value : AUTO_VOICE;
  }
  function genderOf(voice) {
    const name = `${voice?.name || ""} ${voice?.voiceURI || ""}`;
    if (FEMALE_HINTS.test(name)) return "female";
    if (MALE_HINTS.test(name)) return "male";
    return "unknown";
  }
  function languageFor(sentence) {
    return /[\u0600-\u06FF\u0750-\u077F]/.test(String(sentence || "")) ? "ar" : "en";
  }
  function localVoices(voices, lang) {
    const prefix = String(lang || "").toLowerCase();
    return (Array.isArray(voices) ? voices : []).filter(v => v?.localService === true && String(v.lang || "").toLowerCase().startsWith(prefix));
  }
  function chooseVoice(sentence, voices, gender = genderValue(), saved = readStorage(STORAGE.voice, AUTO_VOICE)) {
    const candidates = localVoices(voices, languageFor(sentence));
    const wantedGender = genderValue(gender);
    const savedVoice = voiceValue(saved, candidates);
    if (savedVoice !== AUTO_VOICE) {
      const exact = candidates.find(v => v.voiceURI === savedVoice);
      if (exact && (wantedGender === "auto" || genderOf(exact) === wantedGender)) return exact;
    }
    if (wantedGender !== "auto") return candidates.find(v => genderOf(v) === wantedGender) || null;
    return candidates[0] || null;
  }

  function createController(options = {}) {
    const state = { voices: [], activeButton: null, token: 0, installed: false, voiceListener: null };
    const synth = options.synth || root.speechSynthesis;
    const supported = options.supported ?? hasSpeech();
    const show = message => {
      if (typeof root.toast === "function") root.toast(message);
      else { const toast = byId("toast"); if (toast) { toast.textContent = message; toast.classList.add("show"); } }
    };
    const resetButton = button => {
      if (button && button.isConnected !== false) { button.textContent = label(false); button.setAttribute("aria-label", label(false)); button.title = label(false); }
    };
    function stop() {
      state.token++;
      try { synth?.cancel?.(); } catch (_) {}
      resetButton(state.activeButton);
      state.activeButton = null;
    }
    function refreshVoices() {
      try { state.voices = supported ? Array.from(synth?.getVoices?.() || []) : []; } catch (_) { state.voices = []; }
      fillVoiceSelect();
    }
    function speak(button, spokenText) {
      const text = String(spokenText || "").trim();
      if (!text || !supported) return false;
      if (state.activeButton === button) { stop(); return true; }
      stop();
      const voice = chooseVoice(text, state.voices, genderValue(), readStorage(STORAGE.voice, AUTO_VOICE));
      if (!voice) { show(t("لا يتوفر صوت محلي مطابق لاختيارك لهذه اللغة على هذا الجهاز.", "No matching local voice is available for this language and selection on this device.")); return false; }
      const token = ++state.token;
      let utterance;
      try { utterance = new root.SpeechSynthesisUtterance(text); } catch (_) { show(t("تعذر تجهيز القراءة الصوتية.", "Could not prepare read aloud.")); return false; }
      utterance.voice = voice; utterance.lang = voice.lang; utterance.rate = rateValue();
      const done = () => { if (token !== state.token) return; resetButton(button); state.activeButton = null; };
      utterance.onend = done;
      utterance.onerror = () => { done(); show(t("تعذر تشغيل قراءة الرسالة.", "Message reading could not start.")); };
      state.activeButton = button; button.textContent = label(true); button.setAttribute("aria-label", label(true)); button.title = label(true);
      try { synth.speak(utterance); return true; } catch (_) { done(); show(t("تعذر تشغيل قراءة الرسالة.", "Message reading could not start.")); return false; }
    }
    function installButton(meta, spokenText) {
      const text = String(spokenText || "").trim();
      if (!meta || !text || !supported || meta.querySelector?.(".message-read-aloud")) return null;
      const button = doc().createElement("button"); button.type = "button"; button.className = "message-read-aloud";
      button.textContent = label(false); button.setAttribute("aria-label", label(false)); button.title = label(false);
      // Direct listener on the generated button: no capture/bubble interception.
      button.addEventListener("click", () => speak(button, text)); meta.append(button); return button;
    }
    function fillVoiceSelect() {
      const select = byId("rgnoonReadAloudVoice"); if (!select) return;
      const lang = language(), gender = genderValue(byId("rgnoonReadAloudGender")?.value);
      const list = localVoices(state.voices, lang).filter(v => gender === "auto" || genderOf(v) === gender);
      const automatic = new Option(t("اختيار تلقائي", "Automatic"), AUTO_VOICE);
      select.replaceChildren(automatic);
      for (const voice of list) select.append(new Option(`${voice.name} — ${voice.lang}`, voice.voiceURI));
      const saved = voiceValue(readStorage(STORAGE.voice, AUTO_VOICE), list);
      select.value = saved; if (saved !== readStorage(STORAGE.voice, AUTO_VOICE)) writeStorage(STORAGE.voice, saved);
      const status = byId("rgnoonReadAloudStatus");
      if (status) status.textContent = !supported ? t("القراءة الصوتية غير مدعومة في هذا المتصفح.", "Read aloud is not supported in this browser.") : list.length ? t(`${list.length} صوت محلي متاح لهذه اللغة والاختيار.`, `${list.length} local voice(s) available for this language and selection.`) : t("لا يظهر صوت محلي مطابق حاليًا.", "No matching local voice is currently exposed.");
    }
    function updatePanelLanguage() {
      const field = byId("rgnoonReadAloudRate")?.closest?.(".rgnoon-read-aloud-field");
      if (field) {
        const labels = field.querySelectorAll("label");
        if (labels[0]) labels[0].textContent = t("سرعة قراءة الرسائل", "Message reading speed");
        if (labels[1]) labels[1].textContent = t("نوع الصوت", "Voice type");
        if (labels[2]) labels[2].textContent = t("الصوت المحلي", "Local voice");
        const gender = byId("rgnoonReadAloudGender");
        if (gender?.options?.length >= 3) {
          gender.options[0].textContent = t("تلقائي / أول صوت محلي", "Automatic / first local voice");
          gender.options[1].textContent = t("رجل / Male", "Male");
          gender.options[2].textContent = t("امرأة / Female", "Female");
        }
        const note = field.querySelector(".rgnoon-read-aloud-note");
        if (note) note.textContent = t("تُحفظ الإعدادات على هذا الجهاز فقط. لا تُرسل الرسائل أو الأصوات إلى الخادم. تصنيف الجنس استدلال تقريبي من اسم الصوت وليس ضمانًا.", "Saved on this device only. Messages and voices are not sent to the server. Gender labels are name-based heuristics, not guarantees.");
      }
      doc()?.querySelectorAll?.(".message-read-aloud").forEach(button => {
        const stopping = button === state.activeButton;
        button.textContent = label(stopping);
        button.setAttribute("aria-label", label(stopping));
        button.title = label(stopping);
      });
      fillVoiceSelect();
    }
    function addPanel() {
      const panel = byId("socialPreferences"), grid = panel?.querySelector(".social-preferences__grid");
      if (!panel || !grid || byId("rgnoonReadAloudRate")) return;
      const wrap = doc().createElement("div"); wrap.className = "social-preferences__field rgnoon-read-aloud-field";
      wrap.innerHTML = `<label for="rgnoonReadAloudRate">${t("سرعة قراءة الرسائل", "Message reading speed")}</label><div class="rgnoon-read-aloud-rate-row"><input id="rgnoonReadAloudRate" type="range" min="0.6" max="1.6" step="0.1"><output id="rgnoonReadAloudRateValue" class="rgnoon-read-aloud-rate-value"></output></div><label for="rgnoonReadAloudGender">${t("نوع الصوت", "Voice type")}</label><select id="rgnoonReadAloudGender"><option value="auto">${t("تلقائي / أول صوت محلي", "Automatic / first local voice")}</option><option value="male">${t("رجل / Male", "Male")}</option><option value="female">${t("امرأة / Female", "Female")}</option></select><label for="rgnoonReadAloudVoice">${t("الصوت المحلي", "Local voice")}</label><select id="rgnoonReadAloudVoice"><option value="auto">${t("اختيار تلقائي", "Automatic")}</option></select><small class="rgnoon-read-aloud-note">${t("تُحفظ الإعدادات على هذا الجهاز فقط. لا تُرسل الرسائل أو الأصوات إلى الخادم. تصنيف الجنس استدلال تقريبي من اسم الصوت وليس ضمانًا.", "Saved on this device only. Messages and voices are not sent to the server. Gender labels are name-based heuristics, not guarantees.")}</small><small class="rgnoon-read-aloud-status" id="rgnoonReadAloudStatus" aria-live="polite"></small>`;
      grid.append(wrap);
      const rate = byId("rgnoonReadAloudRate"), output = byId("rgnoonReadAloudRateValue"), gender = byId("rgnoonReadAloudGender"), voice = byId("rgnoonReadAloudVoice");
      rate.value = String(rateValue()); output.textContent = `${Number(rate.value).toFixed(1)}×`;
      rate.addEventListener("input", () => { const value = clampRate(rate.value); rate.value = String(value); output.textContent = `${value.toFixed(1)}×`; writeStorage(STORAGE.rate, String(value)); });
      gender.value = genderValue(); gender.addEventListener("change", () => { const value = genderValue(gender.value); gender.value = value; writeStorage(STORAGE.gender, value); writeStorage(STORAGE.voice, AUTO_VOICE); fillVoiceSelect(); });
      voice.addEventListener("change", () => writeStorage(STORAGE.voice, voiceValue(voice.value, localVoices(state.voices, language()))));
      byId("socialLanguage")?.addEventListener("change", updatePanelLanguage);
      updatePanelLanguage();
    }
    function install() {
      if (state.installed) return api;
      state.installed = true; addPanel(); refreshVoices();
      writeStorage(STORAGE.rate, String(rateValue()));
      writeStorage(STORAGE.gender, genderValue());
      if (supported && synth?.addEventListener && !state.voiceListener) { state.voiceListener = refreshVoices; synth.addEventListener("voiceschanged", state.voiceListener); }
      if (root.addEventListener) root.addEventListener("pagehide", stop);
      if (supported) { root.attachMessageReadAloud = installButton; root.stopMessageSpeech = stop; }
      return api;
    }
    const api = { STORAGE, clampRate, rateValue, genderOf, languageFor, localVoices, chooseVoice, fillVoiceSelect, installButton, speak, stop, refreshVoices, install, state };
    return api;
  }

  const controller = createController();
  const api = { STORAGE, DEFAULT_RATE, RATE_MIN, RATE_MAX, clampRate, genderValue, voiceValue, genderOf, languageFor, localVoices, chooseVoice, createController, controller };
  if (root.document) {
    const boot = () => controller.install();
    if (root.document.readyState === "loading") root.document.addEventListener("DOMContentLoaded", boot, { once: true }); else boot();
  }
  return api;
});
