// Russian lexical normalizer — the 5j.1 leaf analyzer (D-80).
//
// A deterministic leaf analyzer for whole-Cyrillic tokens: `ru_fold` (ё → е) and
// `ru_stem` (the official Snowball Russian stemmer). No dictionary, no model, no
// network, no index and no ranking change: the sibling FTS5 channel and the
// derived TF-IDF vector are 5j.2, and this module is the leaf they consume.
//
// `ru_stem` is a direct port of the official Snowball algorithm
// (`algorithms/russian.sbl`, BSD-3 — © 2001 Dr Martin Porter, © 2004-2005
// Richard Boulton; the licence text ships beside the corpus under
// `tests/fixtures/snowball-russian/COPYING`). The official `voc.txt` /
// `output.txt` corpus is the oracle and every one of its 49 785 pairs must
// reproduce exactly. The stemmer's known errors are accepted and documented,
// never patched by hand: short roots over-stem (`мир` and `мира` → `мир`, while
// `мирный` → `мирн`), homographs collide (`лук`), and proper names are stripped
// as if they were common nouns (`иванов` → `иван`, `иван` → `ива`). Cyrillic
// letters that are not Russian (і, ї, ґ, ў) are excluded at the token level, so
// they never reach the stemmer through the derived-key path.

/** Analyzer version. 5j.2 records it in the FTS meta, where a change forces a rebuild. */
export const RUSSIAN_ANALYZER_VERSION = "snowball-russian-1";

/** The nine Russian vowels — the `v` grouping of `russian.sbl`. */
const VOWELS = new Set(["а", "е", "и", "о", "у", "ы", "э", "ю", "я"]);

/** The lowercase Cyrillic range the `v` grouping is defined over (а…я). */
const CYRILLIC_LETTER_MIN = 0x0430;
const CYRILLIC_LETTER_MAX = 0x044f;

type EndingAction = "delete" | "deleteAfterAOrYa" | "superlative" | "doubleN";

interface Ending {
  readonly text: string;
  readonly action: EndingAction;
}

/** `perfective_gerund` — в/вши/вшись need a preceding а or я; the rest always delete. */
const PERFECTIVE_GERUND: readonly Ending[] = [
  { text: "в", action: "deleteAfterAOrYa" },
  { text: "вши", action: "deleteAfterAOrYa" },
  { text: "вшись", action: "deleteAfterAOrYa" },
  { text: "ив", action: "delete" },
  { text: "ивши", action: "delete" },
  { text: "ившись", action: "delete" },
  { text: "ыв", action: "delete" },
  { text: "ывши", action: "delete" },
  { text: "ывшись", action: "delete" }
];

/** `adjective` — every ending deletes. */
const ADJECTIVE: readonly Ending[] = [
  "ее",
  "ие",
  "ые",
  "ое",
  "ими",
  "ыми",
  "ей",
  "ий",
  "ый",
  "ой",
  "ем",
  "им",
  "ым",
  "ом",
  "его",
  "ого",
  "ему",
  "ому",
  "их",
  "ых",
  "ую",
  "юю",
  "ая",
  "яя",
  "ою",
  "ею"
].map((text) => ({ text, action: "delete" }) as const);

/** The participle endings `adjectival` tries after `adjective`. */
const PARTICIPLE: readonly Ending[] = [
  { text: "ем", action: "deleteAfterAOrYa" },
  { text: "нн", action: "deleteAfterAOrYa" },
  { text: "вш", action: "deleteAfterAOrYa" },
  { text: "щ", action: "deleteAfterAOrYa" },
  { text: "ющ", action: "deleteAfterAOrYa" },
  { text: "ивш", action: "delete" },
  { text: "ывш", action: "delete" },
  { text: "ующ", action: "delete" }
];

/** `reflexive` — ся/сь. */
const REFLEXIVE: readonly Ending[] = [
  { text: "ся", action: "delete" },
  { text: "сь", action: "delete" }
];

/**
 * `verb` — the first group plus `нно` need a preceding а or я; the second group
 * always deletes.
 */
const VERB: readonly Ending[] = [
  { text: "ла", action: "deleteAfterAOrYa" },
  { text: "на", action: "deleteAfterAOrYa" },
  { text: "ете", action: "deleteAfterAOrYa" },
  { text: "йте", action: "deleteAfterAOrYa" },
  { text: "ли", action: "deleteAfterAOrYa" },
  { text: "й", action: "deleteAfterAOrYa" },
  { text: "л", action: "deleteAfterAOrYa" },
  { text: "ем", action: "deleteAfterAOrYa" },
  { text: "н", action: "deleteAfterAOrYa" },
  { text: "ло", action: "deleteAfterAOrYa" },
  { text: "но", action: "deleteAfterAOrYa" },
  { text: "нно", action: "deleteAfterAOrYa" },
  { text: "ет", action: "deleteAfterAOrYa" },
  { text: "ют", action: "deleteAfterAOrYa" },
  { text: "ны", action: "deleteAfterAOrYa" },
  { text: "ть", action: "deleteAfterAOrYa" },
  { text: "ешь", action: "deleteAfterAOrYa" },
  { text: "ила", action: "delete" },
  { text: "ыла", action: "delete" },
  { text: "ена", action: "delete" },
  { text: "ите", action: "delete" },
  { text: "ейте", action: "delete" },
  { text: "уйте", action: "delete" },
  { text: "или", action: "delete" },
  { text: "ыли", action: "delete" },
  { text: "ей", action: "delete" },
  { text: "уй", action: "delete" },
  { text: "ил", action: "delete" },
  { text: "ыл", action: "delete" },
  { text: "им", action: "delete" },
  { text: "ым", action: "delete" },
  { text: "ен", action: "delete" },
  { text: "ило", action: "delete" },
  { text: "ыло", action: "delete" },
  { text: "ено", action: "delete" },
  { text: "ует", action: "delete" },
  { text: "ит", action: "delete" },
  { text: "ыт", action: "delete" },
  { text: "уют", action: "delete" },
  { text: "ят", action: "delete" },
  { text: "ены", action: "delete" },
  { text: "ить", action: "delete" },
  { text: "ыть", action: "delete" },
  { text: "ишь", action: "delete" },
  { text: "ю", action: "delete" },
  { text: "ую", action: "delete" }
];

/** `noun` — every ending deletes. */
const NOUN: readonly Ending[] = [
  "а",
  "ев",
  "ов",
  "ие",
  "ье",
  "е",
  "иями",
  "ями",
  "ами",
  "еи",
  "ии",
  "и",
  "ией",
  "ей",
  "ой",
  "ий",
  "й",
  "иям",
  "ям",
  "ием",
  "ем",
  "ам",
  "ом",
  "о",
  "у",
  "ах",
  "иях",
  "ях",
  "ы",
  "ь",
  "ию",
  "ью",
  "ю",
  "ия",
  "ья",
  "я"
].map((text) => ({ text, action: "delete" }) as const);

/** `derivational` — ост/ость, only inside R2. */
const DERIVATIONAL: readonly Ending[] = [
  { text: "ост", action: "delete" },
  { text: "ость", action: "delete" }
];

/** `tidy_up` — superlative ейш/ейше, the doubled н, and the soft sign. */
const TIDY_UP: readonly Ending[] = [
  { text: "ейш", action: "superlative" },
  { text: "ейше", action: "superlative" },
  { text: "н", action: "doubleN" },
  { text: "ь", action: "delete" }
];

/**
 * The Snowball program for `russian.sbl`: a mutable buffer with a cursor and a
 * backward limit, exactly as the official runtime models it. A slice operation
 * that has already run stays applied when a later action fails — only the
 * cursor is restored — which is why every step below restores the cursor as an
 * offset from the limit instead of an absolute position.
 */
class SnowballRussianStemmer {
  private current = "";
  private cursor = 0;
  private limit = 0;
  private limitBackward = 0;
  private bra = 0;
  private ket = 0;
  private pV = 0;
  private p2 = 0;

  stem(word: string): string {
    this.current = word.split("ё").join("е");
    this.cursor = 0;
    this.limit = this.current.length;
    this.limitBackward = 0;
    this.bra = 0;
    this.ket = this.limit;
    this.pV = this.limit;
    this.p2 = this.limit;
    this.markRegions();
    this.limitBackward = this.cursor;
    this.cursor = this.limit;
    if (this.cursor < this.pV) return this.current;
    this.cursor = this.pV;
    const savedLimitBackward = this.limitBackward;
    this.limitBackward = this.cursor;
    this.cursor = this.limit;
    const atEnd = this.limit - this.cursor;
    const beforeGerund = this.limit - this.cursor;
    if (!this.perfectiveGerund()) {
      this.cursor = this.limit - beforeGerund;
      const beforeReflexive = this.limit - this.cursor;
      if (!this.reflexive()) this.cursor = this.limit - beforeReflexive;
      const beforeMain = this.limit - this.cursor;
      if (!this.adjectival()) {
        this.cursor = this.limit - beforeMain;
        if (!this.verb()) {
          this.cursor = this.limit - beforeMain;
          this.noun();
        }
      }
    }
    this.cursor = this.limit - atEnd;
    const beforeTrailingI = this.limit - this.cursor;
    this.ket = this.cursor;
    if (this.endsWithBefore("и")) {
      this.bra = this.cursor;
      this.deleteSlice();
    } else {
      this.cursor = this.limit - beforeTrailingI;
    }
    const beforeDerivational = this.limit - this.cursor;
    this.derivational();
    this.cursor = this.limit - beforeDerivational;
    const beforeTidyUp = this.limit - this.cursor;
    this.tidyUp();
    this.cursor = this.limit - beforeTidyUp;
    this.limitBackward = savedLimitBackward;
    this.cursor = this.limitBackward;
    return this.current;
  }

  /** `mark_regions` — RV after the first vowel, R2 after the consonant that follows the second vowel. */
  private markRegions(): void {
    this.pV = this.limit;
    this.p2 = this.limit;
    const saved = this.cursor;
    if (this.goPastVowel()) {
      this.pV = this.cursor;
      if (this.goPastNonVowel() && this.goPastVowel() && this.goPastNonVowel()) {
        this.p2 = this.cursor;
      }
    }
    this.cursor = saved;
  }

  private goPastVowel(): boolean {
    for (;;) {
      if (this.inVowel()) return true;
      if (this.cursor >= this.limit) return false;
      this.cursor += 1;
    }
  }

  private goPastNonVowel(): boolean {
    for (;;) {
      if (this.outVowel()) return true;
      if (this.cursor >= this.limit) return false;
      this.cursor += 1;
    }
  }

  private inVowel(): boolean {
    if (this.cursor >= this.limit) return false;
    const code = this.current.charCodeAt(this.cursor);
    if (code < CYRILLIC_LETTER_MIN || code > CYRILLIC_LETTER_MAX) return false;
    if (!VOWELS.has(this.current.charAt(this.cursor))) return false;
    this.cursor += 1;
    return true;
  }

  private outVowel(): boolean {
    if (this.cursor >= this.limit) return false;
    const code = this.current.charCodeAt(this.cursor);
    if (code < CYRILLIC_LETTER_MIN || code > CYRILLIC_LETTER_MAX) return false;
    if (VOWELS.has(this.current.charAt(this.cursor))) return false;
    this.cursor += 1;
    return true;
  }

  /** `eq_s_b` — the text immediately before the cursor, inside the backward limit. */
  private endsWithBefore(text: string): boolean {
    if (this.cursor - text.length < this.limitBackward) return false;
    if (this.current.slice(this.cursor - text.length, this.cursor) !== text) return false;
    this.cursor -= text.length;
    return true;
  }

  /** `[substring] among` — the longest table ending at the cursor, cursor moved to its start. */
  private findEnding(table: readonly Ending[]): Ending | null {
    let best: Ending | null = null;
    for (const ending of table) {
      const start = this.cursor - ending.text.length;
      if (start < this.limitBackward) continue;
      if (this.current.slice(start, this.cursor) !== ending.text) continue;
      if (best === null || ending.text.length > best.text.length) best = ending;
    }
    if (best !== null) this.cursor -= best.text.length;
    return best;
  }

  /** `delete` — remove the slice between `bra` and `ket`. */
  private deleteSlice(): void {
    const adjustment = -(this.ket - this.bra);
    this.current = this.current.slice(0, this.bra) + this.current.slice(this.ket);
    this.limit += adjustment;
    if (this.cursor >= this.ket) this.cursor += adjustment;
    else if (this.cursor > this.bra) this.cursor = this.bra;
  }

  private applyAction(action: EndingAction): boolean {
    switch (action) {
      case "delete":
        this.deleteSlice();
        return true;
      case "deleteAfterAOrYa": {
        const saved = this.limit - this.cursor;
        if (!this.endsWithBefore("а")) {
          this.cursor = this.limit - saved;
          if (!this.endsWithBefore("я")) return false;
        }
        this.deleteSlice();
        return true;
      }
      case "superlative": {
        this.deleteSlice();
        this.ket = this.cursor;
        this.endsWithBefore("н");
        this.bra = this.cursor;
        if (!this.endsWithBefore("н")) return false;
        this.deleteSlice();
        return true;
      }
      case "doubleN": {
        if (!this.endsWithBefore("н")) return false;
        this.deleteSlice();
        return true;
      }
    }
  }

  private perfectiveGerund(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(PERFECTIVE_GERUND);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }

  private adjective(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(ADJECTIVE);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }

  private adjectival(): boolean {
    if (!this.adjective()) return false;
    const saved = this.limit - this.cursor;
    this.ket = this.cursor;
    const ending = this.findEnding(PARTICIPLE);
    if (ending !== null) {
      this.bra = this.cursor;
      if (this.applyAction(ending.action)) return true;
    }
    // The participle list sits inside a `try`: a failed lookup or action restores
    // the cursor and the routine still succeeds, keeping the adjective's deletion.
    this.cursor = this.limit - saved;
    return true;
  }

  private reflexive(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(REFLEXIVE);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }

  private verb(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(VERB);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }

  private noun(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(NOUN);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }

  private derivational(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(DERIVATIONAL);
    if (ending === null) return false;
    this.bra = this.cursor;
    if (this.p2 > this.cursor) return false;
    return this.applyAction(ending.action);
  }

  private tidyUp(): boolean {
    this.ket = this.cursor;
    const ending = this.findEnding(TIDY_UP);
    if (ending === null) return false;
    this.bra = this.cursor;
    return this.applyAction(ending.action);
  }
}

/** `ru_fold` — ё → е. The only normalization the analyzer applies to the raw token. */
export function ruFold(token: string): string {
  return token.split("ё").join("е");
}

/** `ru_stem` — the official Snowball Russian stemmer, applied to the token as given. */
export function ruStem(token: string): string {
  return new SnowballRussianStemmer().stem(token);
}

const WHOLE_CYRILLIC = /^\p{Script=Cyrillic}+$/u;
const NON_RUSSIAN_CYRILLIC = /[іїґў]/u;

/** Eligibility — whole-Cyrillic tokens of at least three letters, without Ukrainian/Belarusian-only letters. */
export function isEligibleRussianToken(token: string): boolean {
  return token.length >= 3 && WHOLE_CYRILLIC.test(token) && !NON_RUSSIAN_CYRILLIC.test(token);
}

/**
 * The derived keys of an eligible token: at most two, `ru_fold` then `ru_stem`
 * on the folded token, unique and different from the lowercased raw token. An
 * ineligible token derives nothing. Raw text is never replaced by these keys.
 */
export function russianDerivedKeys(token: string): readonly string[] {
  if (!isEligibleRussianToken(token)) return [];
  const raw = token.toLowerCase();
  const folded = ruFold(raw);
  const keys: string[] = [];
  for (const key of [folded, ruStem(folded)]) {
    if (key !== raw && !keys.includes(key)) keys.push(key);
  }
  return keys;
}
