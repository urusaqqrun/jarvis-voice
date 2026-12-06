// JarvisVoice 核心：轉寫結果的小工具。

// 只有標點、空白的逐字稿（雜音常轉出這種）不貼。
export function isSpeech(text) {
  return /[\p{L}\p{N}]/u.test(text);
}

// 整段只有語氣詞（嗯、呃、啊、欸、um、uh 這類）和標點：AI 整理只有這種情況可以不寫。
const FILLER_ZH = /[嗯呃啊欸]/gu;
const FILLER_EN = /\b(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+|m+)\b/giu;
export function onlyFiller(text) {
  return !isSpeech(String(text ?? '').replace(FILLER_EN, '').replace(FILLER_ZH, ''));
}

// 中文、日文的字（漢字、假名、注音）與中日文標點、全形字：前後不用空白
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Bopomofo}　-〿＀-￯]/u;

// 字跟字之間用空白隔開的文字：英文、數字、韓文、越南文這類
export const isSpacedChar = (char) => /[\p{L}\p{Nd}]/u.test(char) && !CJK.test(char);

// 這個字後面接下一段要空一格：用空白隔開的文字、英文標點
export const spaceAfter = (char) => isSpacedChar(char) || /[.,!?;:)]/.test(char);

// 句尾補一個空白，下一句才不會黏在一起；中文、日文不用。
export const withSpacing = (text) => (spaceAfter(text.slice(-1)) ? `${text} ` : text);
