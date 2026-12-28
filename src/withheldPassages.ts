import { identityOf } from "./withheldCharts";
import { fingerprints, holdsWrongReading, wrongReadingsIn, type WrongReading, type WrongReadings } from "./withheldReadings";

/**
 * Library passages whose stored words differ from the original page in a way that could change care. Each is replaced by
 * a pointer to the original on every library route; nothing stored is changed, and other text stays word for word.
 *
 * A rule goes when the stored text is corrected. Add one only after the words were compared with the page image.
 *
 * Matching is copied from josh-mcp-gateway src/withheldPassages.ts (122ebbae), without its check for text cut short with
 * "…" (the hub hides on whole passages, before it shortens them) and its match of a rule by stored title (a passage here
 * comes with its key and metadata, not a title alone). The rules below are only the older ones. The gateway's
 * full list is kept out of this public repository and read at search time: see libraryHides.ts. Add new rules there.
 */
export const PASSAGE_NOTICE =
  "[Withheld: the library's copy of this part doesn't match the original page. Open the original document.]";

export interface PassageRule {
  /** What was checked, for the reader of this file. */
  about: string;
  /** Names the document, for words that could be right elsewhere. */
  document?: RegExp;
  /** Names the document inside a text, where the plain name could turn up in another. Without it, `document` is used. */
  inText?: RegExp;
  /** Leave text alone when nothing names its document. Without this, a rule also applies to unnamed text. */
  mustBeNamed?: boolean;
  /** Any one is enough. Each is wording the original page doesn't have. */
  wrong: readonly RegExp[];
  /** Pages of the named document that go whole, with "page", or whose AI readings go, with "figure". Needs `document`. */
  pages?: readonly number[];
  /** Tables of the named document that go whole on the routes that open one by its own key, and so never say which page it is on. */
  tables?: readonly string[];
  /** "line" hides the matching line; "reading" hides the whole AI reading of that page. "page" and "figure" go by page number, and by the words for a piece cut away from its page marker. */
  hide: "line" | "reading" | "page" | "figure";
  /** A chart laid out one step per paragraph: in text with no page markers, a match hides all of it, as a page rule does. */
  wholeWhenUnmarked?: boolean;
  /** A right warning that shares a line with the wrong wording: it stays, after the notice. */
  keeps?: RegExp;
}

/** Every rule was compared with the original page image on 22 Dec 2026. */
export const PASSAGE_RULES: readonly PassageRule[] = [
  {
    about: "Slow-release paracetamol overdose, both copies: 30 g or 500 mg/kg goes to acetylcysteine, not 'no further investigations'",
    wrong: [/\b500 ?mg ?\/ ?kg\b(?: or more)?\W{0,20}no further investigations?\b/],
    hide: "reading",
  },
  {
    about: "Acute behavioural disturbance, child and adolescent chart: clozapine written for olanzapine",
    wrong: [/\bim clozapine\W{0,4}0\.2 ?mg ?\/ ?kg\b/],
    hide: "reading",
  },
  {
    about: "Peel severe behavioural disturbance guideline, page 15 chart: ketamine 4.5 mg/kg written for 4-5 mg/kg",
    document: /547923d4|behaviou?ral disturbance|\basbd\b/,
    wrong: [/\bketamine\W{0,4}4\.5 ?mg ?\/ ?kg\b/, /\b4\.5 ?mg ?\/ ?kg \(?(?:im|intramuscular)/],
    hide: "reading",
  },
  {
    about: "Fiona Stanley clozapine guideline, page 11 chart: wrong blood limits, missed-dose times and side-effect advice",
    document: /33356fd6|clozapine/,
    wholeWhenUnmarked: true,
    wrong: [
      /\bwbc greater than 3\.5 x 10\W?9 ?\/ ?l and neutrophils ≥ ?1\.5\b/,
      /\bcontact hospital and clozapine monitoring centre\b/,
      /\bclozapine missed for more than 7 days\b/,
      /\btotal of 12 weeks\W{0,2} monitoring before recommence\b/,
      /\bmonitor weekly for 8 weeks then continue with monthly\b/,
      /\(within 1st week\) but may occur at any time\b/,
      /\bprotein c and s, antiphospholipid\b/,
      /\breduce rate of dose increase\. check cbc\b/,
    ],
    hide: "reading",
  },
  {
    about: "Dabigatran, both copies: 110 mg twice daily is for 75 and over, not under 75",
    wrong: [/< ?75 years (?:&|&amp;|and) ≤ ?49 ?ml ?\/ ?min\b/, /\bage ≥ ?75 years then 150 ?mg twice daily\b/],
    hide: "line",
  },
  {
    about: "Armadale alcohol withdrawal chart: wrong score bands and stopping score",
    document: /6b61daa8|alcohol|ciwa/,
    wrong: [
      /\bmoderate 5-14 5-15 ?mg\b/,
      /\bmild 0-4 nil\b/,
      /\bscore of 10 or above,? ciwa-ar observations must be repeated\b/,
      /\btotal score of 0 or less documented\b/,
      /\brepeat in four hours if severe\b/,
      /\brepeat in one hour if mild\b/,
      /\bwithout i\.?v\.? access may receive oral thiamine\b/,
    ],
    hide: "reading",
  },
  {
    about: "Fiona Stanley diabetic ketoacidosis chart, page 13: a ketorolac dose and potassium volumes that aren't on the page",
    wrong: [/\bketorolac 0\.4 ?mg ?\/ ?ml\b/, /\bprimed 480 ?ml potassium chloride\b/, /\bglucose concentrations? drops? ≥ ?14\.0 ?mmol\b/],
    hide: "reading",
  },
  {
    about: "Fiona Stanley diabetic ketoacidosis chart, page 12: wrong severity limits and 'clear' written for 'cease' insulin",
    document: /f07a68b2|ketoacidosis|\bdka\b/,
    wholeWhenUnmarked: true,
    wrong: [/\bglucose ≥ ?17 ?mmol ?\/ ?l or known diabetes\b/, /\bclear iv insulin infusion\b/, /\brecommend usual basal insulin within next meal\b/],
    hide: "reading",
  },
  {
    // The other copy of this chart has it the right way round.
    about: "Immediate-release paracetamol overdose: Yes and No swapped, so 'no treatment' is given when the limits are not met",
    document: /b33eb0d3|guideline summary/,
    mustBeNamed: true,
    wholeWhenUnmarked: true,
    wrong: [/\bno no further treatment required\b/, /\byes complete standard acetylcysteine infusion\b/],
    hide: "reading",
  },
  {
    // 2 x 2.5 mg is right for ages 1 to 5 in another chart, so this one needs the document's name.
    about: "Adult acute asthma algorithm: salbutamol 2 x 2.5 mg written for 2 x 5 mg",
    document: /72d3cedb|acute asthma algorithm/,
    mustBeNamed: true,
    wholeWhenUnmarked: true,
    wrong: [/\b2 x 2\.5 ?mg nebuli?[sz]?\w* via continuous\b/, /\bif patient can breathe through spacer\b/],
    hide: "reading",
  },
  {
    about: "Graylands clozapine bulletin: starting and increasing doses that aren't in it",
    document: /a082f095|clozapine/,
    wrong: [
      /\bweekly increase by 12\.5 ?mg\b/,
      /\bstart dose: 0-5 ?mg ?\/ ?day\b/,
      /\bincrease every week by 10 ?% up to 300 ?mg\b/,
      /\bincrease by 10 ?% each subsequent month\b/,
    ],
    hide: "line",
  },
  {
    about: "Detailed clozapine guide, page 155: stop rule says AND where the page says AND/OR, and 7 days where it says 72 hours",
    document: /ccd1b745|detailed clozapine guide/,
    mustBeNamed: true,
    wrong: [
      /\bwbc ?< ?3\.0\b.{0,14} and neutrophils ?< ?1\.5\b.{0,20}\bstop clozapine\b/,
      /\bclozapine missed for less than 7 days then no change\b/,
      /\bclozapine missed between 7-28 days then monitor weekly\b/,
    ],
    hide: "line",
  },
  {
    // Other clozapine documents can rightly start at 12.5 mg daily.
    about: "Graylands clozapine bulletin, page 1: a starting dose that isn't on the page",
    document: /a082f095|clozapine initiation guidelines/,
    mustBeNamed: true,
    wrong: [/\bstart dose: 12\.5 ?mg daily\b/],
    hide: "line",
  },
  {
    // 800 mg a day can be right for other medicines, so this one needs the document's name.
    about: "Next Step withdrawal guide, page 33: clonidine in mg written for micrograms",
    document: /4d844cd6|aod withdrawal|alcohol and other drug withdrawal/,
    mustBeNamed: true,
    wrong: [/\b50 ?mg ?- ?150 ?mg\b/, /\bmaximum 800 ?mg daily\b/, /\binform doctor if bp ?< ?90\/60 ?mmhg\b/],
    hide: "reading",
  },
  {
    about: "Next Step withdrawal guide: clonidine doses in mg, wherever the text doesn't name its document",
    wrong: [/\b(?:commence|prn) 50 ?mg ?- ?150 ?mg\b/],
    hide: "line",
  },
  {
    // The rest of the chart gives clonidine doses, which must not show without the rule for when not to give it.
    about: "Next Step withdrawal guide, page 17: any one of low blood pressure, slow pulse or dizziness is enough, not two together",
    document: /4d844cd6|aod withdrawal|alcohol and other drug withdrawal/,
    mustBeNamed: true,
    wrong: [/\bbp ?< ?90\/50 ?mmhg and hr ?< ?50 or light/],
    hide: "reading",
  },
  {
    about: "Armadale clozapine chart: stop rule says AND where the page says AND/OR",
    document: /0b97f304|clozapine chart|clozapine initiation and titration chart/,
    mustBeNamed: true,
    wrong: [/\bwbc ?< ?3\.0\b.{0,14} and neutrophils ?< ?1\.5\b.{0,20}\bstop clozapine\b/, /\bclozapine dose: 12\.5 ?mg once daily on day 1, then titrated\b/],
    hide: "line",
  },
  {
    about: "Fiona Stanley agitation guide, pages 9 to 14: wrong medicines and doses, such as lurasidone or quetiapine injections written for olanzapine",
    document: /agitation|arousal/,
    wrong: [
      /\blurasidone im\b/,
      /\boral clozapine 1 ?mg prn\b/,
      /\b0\.5 ?mg ?- ?1 ?mg or quetiapine immediate release po 25 ?mg\b/,
      /\bchlorpromazine im 5 to 10 ?mg\b/,
      /\bquetiapine im 2\.5 to 5 ?mg\b/,
      /\blorazepam im 2\.5 ?mg ?- ?5 ?mg\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same guide: every AI reading in it was wrong, so a cut-off piece of one goes too. The page text and the guide's other version stay",
    document: /medication for agitation and arousal in inpatients/,
    mustBeNamed: true,
    wrong: [
      /\bai-extracted\b/,
      /\bthis guideline outlines the pharmacological management\b/,
      /\bif (?:agitation|mild|moderate|unwilling)\b.{0,160}\bthen\b/,
      /(?:^|\s)[a-z]{1,2}\[[a-z]/,
      /\bmedication,? then\b/,
      /\bthen (?:use|consider|step|specify)\b/,
      /", "/,
    ],
    hide: "reading",
  },
  {
    about: "Fiona Stanley ICU infusion guideline, pages 2 to 8: doses and rates moved to the wrong medicine, or with the wrong unit",
    document: /43e11d14|\binfusions? in the intensive care unit\b|\bicu (?:drug|intravenous) infusion guideline/,
    wrong: [
      /\bloading dose peripheral\W{0,6}500 ?mg in 500 ?ml at 300 ?ml\b/,
      /\bover 30-60 minutes: glucose 5 ?%\W{0,6}value\W{0,6}4\.2 ?ml\b/,
      /\binitial rate: calcium gluconate\b/,
      /\b0-0\.1 microg ?\/ ?kg ?\/ ?hr\b/,
      /\binitially 2\.5-5 microg ?\/ ?min\b/,
      /\bglyceryl trinitrate\W{0,6}value\W{0,6}dose: 50 ?mg ?\/ ?10 ?ml\b/,
      /\bmaximum labetalol dose\b/,
      /\bmaximum dose: 30 ?mcg ?\/ ?min\b/,
      /\bmidazolam infusion recommended only on consultant order\b/,
      /\bmaximum daily dosage: 1\.13 ?mg\b/,
      /\b50 ?ml \(single strength\)\W{0,3}100 ?ml \(double strength\)/,
    ],
    hide: "reading",
  },
  {
    about: "The same guideline: its AI readings are the only text in it written as name and value pairs, so a cut-off piece of one goes too",
    document: /43e11d14/,
    mustBeNamed: true,
    wrong: [
      /"[^"]{2,80}": ?"/,
    ],
    hide: "reading",
  },
  {
    about: "Peel alcohol withdrawal guideline, page 9 chart: diazepam from a score of 8 where the page says none until 10, and the 120 mg daily maximum is missing",
    document: /e44ed571|alcohol|ciwa/,
    wrong: [
      /\bciwa-ar score = 8-15\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same chart: a cut-off piece, which would show doses without the daily maximum. The guideline's other pages aren't written this way",
    document: /e44ed571/,
    mustBeNamed: true,
    wrong: [
      /(?:^|\s)[a-z]{1,2}\[[a-z]/,
      /\bif ciwa-ar score\b.{0,20}\bthen\b/,
    ],
    hide: "reading",
  },
  {
    about: "Rockingham acutely aroused patient standard, page 3 chart: boluses up to 30 mg written for 10 to 20 mg, and antipsychotics called benzodiazepines",
    document: /8a975b8b|acutely aroused|agitation|arousal/,
    wrong: [
      /\blarger boluses up to 30 ?mg\b/,
      /\boral benzodiazepines like lorazepam\b.{0,60}\bolanzapine wafer\b/,
    ],
    hide: "reading",
  },
  {
    about: "Rockingham acutely aroused patient standard, page 4 chart: antipsychotics given at step 1, and step 2 at the higher alternative doses",
    document: /8a975b8b|acutely aroused|agitation|arousal/,
    wrong: [
      /\bstep 1: lorazepam 1-2\.5 ?mg or quetiapine\b/,
      /\bstep 2: quetiapine 100 ?mg or olanzapine 10 ?mg\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same two charts: cut-off pieces, including IM olanzapine without the page's warning about IM benzodiazepines",
    document: /8a975b8b/,
    mustBeNamed: true,
    wrong: [
      /\bdroperidol 5 ?mg im or olanzapine 10 ?mg im\b/,
      /\bolanzapine 10 ?mg im dose may be repeated\b/,
      /\bevery 15 minutes for 30 minutes then hourly\b/,
      /\b1-2\.5 ?mg or quetiapine\b/,
      /\bquetiapine (?:50|100) ?mg or olanzapine (?:5|10) ?mg or chlorpromazine\b/,
    ],
    hide: "reading",
  },
  {
    about: "Fiona Stanley emergency drug tables, page 1: aminophylline loading dose and adrenaline starting rate that aren't on the page",
    document: /11e32125|\bed drug tables\b|\bicu intravenous infusion guideline/,
    wrong: [
      /\bloading dose peripheral\W{0,6}500 ?mg in 500 ?ml\b/,
      /\bloading dose central\W{0,6}1250 ?mg\b/,
      /\binitial rate\W{0,6}1-15 ?microg ?\/ ?min\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same page: a cut-off piece. The other AI readings in these tables use different field names",
    document: /11e32125|\bed drug tables\b/,
    mustBeNamed: true,
    wrong: [
      /"(?:(?:single|double) strength )?(?:initial|loading|maintenance) (?:dose|rate|peripheral|central)(?: peripheral| central)?": ?"/,
      /"(?:pump rate|usual range|admin route|infusion volume)": ?["\[{]/,
    ],
    hide: "reading",
  },
  {
    about: "Fiona Stanley clozapine guideline, page 12 chart: a made-up rule for people over 65, and the 25-50 mg steps and 100 mg weekly maximum are missing",
    document: /33356fd6|clozapine/,
    wholeWhenUnmarked: true,
    wrong: [
      /\b65 years of age must have\b/,
      /\bbaseline monitoring before starting therapy\b/,
      /\bbefore starting therapy beyond 200 ?mg\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same chart: a cut-off piece that says the dose may be increased and stops before 'slowly in increments of 25-50 mg (maximum 100 mg/week)'",
    document: /33356fd6/,
    mustBeNamed: true,
    wholeWhenUnmarked: true,
    wrong: [
      /\bdaily dose may be increased(?! slowly)/,
    ],
    hide: "reading",
  },
  {
    about: "Clozapine titration slides, page 1: doses that aren't on the page, which is a title slide",
    document: /a0c89d21|clozapine/,
    wrong: [
      /\bincrease dose by 7\.5 ?mg every week\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same slide: a cut-off piece with its invented starting dose",
    document: /a0c89d21/,
    mustBeNamed: true,
    wrong: [
      /\binitiate treatment at 12\.5 ?mg\b/,
      /\b7\.5 ?mg every week\b/,
      /\buntil reaching target dose\b/,
    ],
    hide: "reading",
  },
  {
    about: "Clozapine titration slides, page 2: call the doctor at a drop of 5 mmHg or a breathing rate of 6 or more, written for over 30 mmHg and under 8 or over 22",
    document: /a0c89d21|clozapine/,
    wrong: [
      /\bpostural drop\W{0,4}≥ ?5 ?mm ?hg\b/,
      /\brate\W{0,4}≥ ?6 or\b/,
    ],
    hide: "reading",
  },
  {
    about: "WACHS clozapine chart guidelines, page 12: evening doses for days 6, 7 and 8 written as 25, 50 and 75 mg where the page says 50, 75 and 100 mg",
    document: /4ca5d626|clozapine/,
    wrong: [
      /\bday 5-6: morning - 25 ?mg.{0,4}evening - 25 ?mg\b/,
      /\bday 7: morning - 25 ?mg.{0,4}evening - 50 ?mg\b/,
      /\bday 8: morning - 25 ?mg.{0,4}evening - 75 ?mg\b/,
    ],
    hide: "reading",
  },
  {
    about: "The same page: a cut-off piece of its day-by-day list. The guideline's own text isn't written this way",
    document: /4ca5d626/,
    mustBeNamed: true,
    wrong: [
      /\bday \d{1,2}(?:-\d{1,2})?: morning -/,
      /\bmorning - \d[\d.]* ?mg.{0,4}evening -/,
    ],
    hide: "reading",
  },
  {
    about: "Paracetamol overdose flow charts, pages 1 and 2: Yes and No swapped, and 30 g or more sent to 'no further investigations'. The page text has lost its arrows, so all of it goes",
    document: /b33eb0d3/,
    mustBeNamed: true,
    pages: [1, 2],
    wrong: [/\bparacetamol\b/, /\bacetylcysteine\b/, /\bnomogram\b/, /\bcharcoal\b/, /\balt ?[≤>] ?50\b/, /\bno further (?:treatment|investigations?)\b/, /\bdose second bag\b/, /\b4 hours apart\b/],
    hide: "page",
  },
  {
    // Three heart-disease guides share this title and their text is right, so here the title needs the chart's own words too.
    about: "The same paracetamol charts in a copy known only by its title",
    document: /\bguideline summary\b/,
    // The article these pages come from may print the same heading, so words inside a text name the document only in its citation header.
    inText: /\bsource: guideline summary\b/,
    mustBeNamed: true,
    wholeWhenUnmarked: true,
    wrong: [/\bacetylcysteine\b/, /\bnomogram\b/, /\bparacetamol (?:concentrations?|ingestions?|overdoses?)\b/, /\bactivated charcoal\b/, /\bdose ingested\b/, /\bdose second bag\b/, /\b4 hours apart\b/],
    hide: "reading",
  },
  {
    about: "East Metro agitation guideline, page 12, over 65s: IM haloperidol or olanzapine in Parkinsonism where the page says only quetiapine, single doses written as 24-hour maximums, and the 16-17 table merged in",
    document: /be897afd/,
    mustBeNamed: true,
    pages: [12],
    tables: ["table_06"],
    wrong: [
      /\bparkinsonism\b.{0,80}\b(?:quetiapine|haloperidol|arousal)\b/,
      /\bolder patients \(over 65\b/,
      /\bhaloperidol po ?\/ ?im\b.{0,40}\b0\.25 ?- ?0\.5 ?mg\b/,
      /\badult: 12\.5 ?- ?25 ?mg\b/,
      /\bolanzapine\b.{0,40}\b2\.5 ?mg\b/,
      /\badult: 2\.5 ?mg po or im\b/,
      /\badult: (?:0\.25 ?- ?0\.5|12\.5 ?- ?25|2\.5) ?mg (?:po|im|po or im) \(max dose (?:2|10|100) ?mg in 24 ?h/,
      /\btotal of 3 doses ?\/ ?10 ?mg\b/,
      /\bnot proceed onto steps 2 - 4\b/,
    ],
    hide: "page",
  },
  {
    about: "WA clozapine safety guideline, page 42, myocarditis: 'Cease clozapine' has lost its trigger, and CRP over 100 runs straight on to 'Continue clozapine'",
    document: /50327080/,
    mustBeNamed: true,
    pages: [42],
    wrong: [
      /\bclozapine-induced myocarditis patient starting clozapine\b/,
      /\bcrp greater than 100\b/,
      /\bcrp 50 to 100\b/,
      /\btwice the upper limit\b/,
      /\bcease clozapine\b.{0,40}\brepeat echocardiography\b/,
      /\bcontinue clozapine with increased\b/,
      /\bif the patient develops\b/,
      /\bdeveloping illness until features\b/,
      /\bbaseline:? \W{0,3}troponin\b/,
    ],
    hide: "page",
  },
  {
    about: "Detailed clozapine guide, page 155: an old chart that says no paracetamol until a doctor is told, and bulk-forming laxatives, both reversed in the chart that replaced it",
    document: /ccd1b745|detailed clozapine guide/,
    mustBeNamed: true,
    pages: [155],
    tables: ["table_51", "table_52", "table_53", "table_54"],
    wrong: [
      /\bdo not give paracetamol until\b/,
      /\buse bulk forming laxatives\b/,
      /\bmodified from maudsley\b/,
      /\bif clozapine dose is missed for ?48 hours\b/,
      /\bobservations during first 7 days of therapy must\b/,
      /\bclozapine missed for ?< ?72 hours\b/,
      /\bcheck fbc, wcc, creatine kinase\b/,
      /\bwbc and neutrophils?\b.{0,40}\bstop clozapine therapy immediately\. contact haematologist\b/,
    ],
    hide: "page",
  },
  {
    about: "King Edward emergency file, page 13: lorazepam in grams, the wrong Act for the mental health arm, and no injection box",
    document: /1c16c893/,
    mustBeNamed: true,
    pages: [13],
    wrong: [/\bcapacity to consent = \w+ then\b/, /\bassessment principles for mental health\/psychiatric\b/, /\bmental health\/psychiatric\] b\[/],
    hide: "figure",
  },
  {
    about: "Emergency department psychiatry guide, page 52, methamphetamine sedation: doses without the page's warnings",
    document: /d7582542/,
    mustBeNamed: true,
    pages: [52],
    wrong: [/"rule": "/],
    hide: "figure",
  },
  {
    about: "Acuphase monitoring, page 3, private and public copies: pregnancy is a contraindication, not 'avoid unless benefits outweigh risks'",
    document: /3efa6b42|\brecommended frequency times for vital observations\b/,
    mustBeNamed: true,
    pages: [3],
    wrong: [/\bif pregnancy then avoid\b/, /\bcautionary use during pregnancy\b/, /\bthis chart outlines the contraindications and precautions for prescribing clopixol\b/, /\bthen contraindicated\b/],
    hide: "figure",
  },
  {
    about: "Rockingham acutely aroused patient standard, page 9: intubation without the consultants' agreement",
    document: /8a975b8b/,
    mustBeNamed: true,
    pages: [9],
    wrong: [/\bthe decision to intubate must occur under extenuating\b/, /\bif highly aggressive patient then\b/, /\bmanagement plan for highly aggressive patients requiring\b/, /\bintubation criteria\] m\[/, /\bbed available\?\] - ?h\[/],
    hide: "figure",
  },
  {
    about: "Seclusion in child and adolescent wards, page 17: the doctor's examination at least every two hours is left out",
    document: /e38da347/,
    mustBeNamed: true,
    pages: [17],
    wrong: [/\bseclosion\b/, /\bpsychosocial care workers\b/, /\bthis flowchart outlines the process for (?:authorizing seclusion|extending and ceasing)\b/, /\"if (?:child|release child|revocation|debrief|provide|notify|update|complete|mp makes)\b/],
    hide: "figure",
  },
  {
    about: "Restraint and seclusion slides, page 5: an oral order lasts under 2 hours, not up to 3",
    document: /c249c37c/,
    mustBeNamed: true,
    pages: [5],
    wrong: [/≤ ?3 hours\b/, /\bhas an oral order been made to seclude\? then\b/, /\bpost seclusion then complete 110\b/, /\b11e to decide if inclusion\b/],
    hide: "figure",
  },
  {
    about: "Serotonin syndrome, page 32: the Yes branches that make the diagnosis are missing",
    document: /d6d032dc/,
    mustBeNamed: true,
    pages: [32],
    wrong: [/\bspontaneous clonus no\b/, /\bocular clonus no\b/, /\btremor and hyperreflexia no\b/, /\bnot significant serotonin toxicity\b/],
    hide: "figure",
  },
  {
    about: "Side effects guide, page 4: 'renal surgery' for 'renal, surgery', and the red-flags table is missing",
    document: /side effects v11|0575263e/,
    mustBeNamed: true,
    pages: [4],
    wrong: [/\bcardiology, renal surgery\b/, /\bmarication\b/, /"step": ?\d, "action": "/],
    hide: "figure",
  },
  {
    about: "North Metro acute deterioration procedure, page 8: 'the darker colour applies' and 'escalate to the next level' are missing",
    document: /0f9f3bf4/,
    mustBeNamed: true,
    pages: [8],
    wrong: [/\btwo different colou?r areas then refer\b/, /\bif increased surveillance shows no improvement\b/, /\bpatients repeatedly triggering\]/, /\bif no improvement after senior nurse\b/],
    hide: "figure",
  },
  {
    about: "Clozapine monitoring slides, pages 2, 5 and 6: doses made up from a page that only lists resources, and constipation checks written as every two weeks for every four",
    document: /19264a89/,
    mustBeNamed: true,
    pages: [2, 5, 6],
    wrong: [/\bstart low dose of clozapine\b/, /\bincrease dose by 50-75 ?mg every week\b/, /\bcontinue monitoring monthly thereafter\b/, /\bthen biweekly thereafter\b/, /\burine and electrolyte balance\b/],
    hide: "figure",
  },
  {
    about: "Graylands clozapine bulletin, page 2: wrong observation times, and rapid re-titration written about the blood test",
    document: /a082f095/,
    mustBeNamed: true,
    pages: [2],
    wrong: [/\bfbc re-titration should be rapid\b/, /\bthen every six hours for next 24 hours\b/, /\bmonitor temperature, respiration rate, pulse, blood pressure daily\b/],
    hide: "figure",
  },
  {
    about: "The same bulletin, page 3: waist and weight 'regularly' where the page says at the start, then monthly",
    document: /a082f095/,
    mustBeNamed: true,
    wrong: [/\bassess bmi and waist circumference regularly\b/],
    hide: "reading",
  },
  {
    about: "East Metro alcohol and drug withdrawal guideline, page 1: use the charts 'if available', where the page says who supplies them if they aren't on the ward",
    document: /f13667bd/,
    mustBeNamed: true,
    pages: [1],
    wrong: [/\brelevant withdrawal charts if available\b/],
    hide: "figure",
  },
  {
    about: "Detailed clozapine guide, pages 153 and 162: a rivaroxaban dose read off a blank page, and 200 mg written as the daily maximum",
    document: /ccd1b745|detailed clozapine guide/,
    mustBeNamed: true,
    pages: [153, 162],
    hide: "figure",
    wrong: [/\bmedication name xarelto\b/, /\bmaximum daily dose is 200 ?mg/],
  },
  {
    about: "Clozapine 'Five Cs' slides, page 2: restarting after a break of over 48 hours, not 3 months",
    document: /75426771/,
    mustBeNamed: true,
    pages: [2],
    hide: "figure",
    wrong: [/\bre-started suddenly after break ?3 months\b/],
  },
  {
    about: "Getting clozapine after hours: a low blood count goes to urgent review, and the 48-hour missed-dose question is missing",
    document: /6b7b1e93/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\bif wbc < 3\.0.{0,60}\bthen could presentation be clozapine-related\b/],
  },
  {
    about: "Royal Perth clozapine procedure, page 15: COVID-related non-attendance goes to screening, not to rebooking",
    document: /9950e118/,
    mustBeNamed: true,
    pages: [15],
    hide: "figure",
    wrong: [/\bdna is covid related and consumer physically well\b/],
  },
  {
    about: "Suicide risk guide, page 11: 'don't let the person leave' and 'make immediate referral' are missing",
    document: /ea0470b2/,
    mustBeNamed: true,
    pages: [11],
    hide: "figure",
    wrong: [/\bif low, then discuss support options\b/, /\bif significant\/extreme, then attend to immediate safety\b/],
  },
  {
    about: "Fiona Stanley diabetic ketoacidosis protocol, page 12 form: first bag 500 mL for 1000 mL an hour, no insulin named, and glucose 10% at 1.25 for 125 mL an hour",
    document: /1acabb36/,
    mustBeNamed: true,
    pages: [12],
    hide: "figure",
    wrong: [/\bl sodium chloride nil (?:500|250|167) \d hr iv\b/, /\bglucose 10 ?% nil 1\.25\b/, /\bfixed rate iv insulin infusion \(0\.1 ?units ?\/ ?kg ?\/ ?h\) patient weight\b/],
  },
  {
    about: "Charles Gairdner diabetic ketoacidosis record, page 10: glucose 'over 14' written for 'under 14'",
    document: /3935b213/,
    mustBeNamed: true,
    pages: [10],
    hide: "figure",
    wrong: [/\bglucose is ?14 ?mmol\b/, /\bresolution of capillary ketonemia\b/],
  },
  {
    about: "The same record, page 11: glucose limit 15 for 14, insulin in mg/kg/hr for units, and medicine names that aren't on the page",
    document: /3935b213/,
    mustBeNamed: true,
    pages: [11],
    hide: "figure",
    wrong: [/\bwhen blood glucose [≥<] ?15 ?mmol\b/, /\bprescribed ?\/ ?delivered mg ?\/ ?kg ?\/ ?hr\b/, /\bpramatex\b/, /\bcredil\b/],
  },
  {
    about: "Acetylcysteine infusion procedure, page 8 sample charts: the 500 mL and 1000 mL bags are missing, so 60 mL and 30 mL read as the glucose volume",
    document: /c6cfd6b2/,
    mustBeNamed: true,
    pages: [8],
    hide: "figure",
    wrong: [/\bdissolved in (?:60|30) ?ml of 5 ?% glucose\b/, /\bacetylcysteine 12 ?g = 60 ?ml given over\b/, /\bfluid treatment chart specifies the administration of acetylcysteine\b/],
  },
  {
    about: "Paracetamol poisoning algorithm: a raised level or raised liver tests goes to 'patient education' where the page gives acetylcysteine",
    document: /e084225e/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\byes aggressive patient education\b/, /\byes no yes (?:aggressive|give activated)\b/, /\brepeated supratherapeutic ingestion \(rsti\): the ingestion of 1 dose\b/],
  },
  {
    about: "Charles Gairdner anaphylaxis pathway, page 4: fluid volumes given to metaraminol, and reasons for longer observation listed as reasons to discharge",
    document: /82f3bf8a/,
    mustBeNamed: true,
    pages: [4],
    hide: "figure",
    wrong: [/\bgiving metaraminol over 20-30 ?mins\b/, /\bincrease by the starting rate every 3 ?min\b/, /\bmetraminol\b/, /\batropise\b/, /\bmin of epinephrine\b/, /\bhaemodynamically stable,? \W{0,4}live alone\b/],
  },
  {
    about: "The same pathway, page 3: 'ephedrine' written for epinephrine, and the breathing and circulation signs are missing",
    document: /82f3bf8a/,
    mustBeNamed: true,
    pages: [3],
    hide: "figure",
    wrong: [/\badrenaline ?\/ ?ephedrine\b/],
  },
  {
    about: "Fiona Stanley heparin reversal, page 5: the 1 mg protamine dose and the 50 mg maximum are missing",
    document: /50248d8c/,
    mustBeNamed: true,
    pages: [5],
    hide: "figure",
    wrong: [/\badminister protamine per 100 units heparin\b/, /\bif infusion withheld [12] hours?: reduce to\b/],
  },
  {
    about: "The same guideline, page 9: vitamin K doses turned into INR ranges",
    document: /50248d8c/,
    mustBeNamed: true,
    pages: [9],
    hide: "figure",
    wrong: [/\binr (?:between|above) \d-\d ?mg ?\/ ?kg\b/, /\bif inr ?<? ?\d and (?:no risk|clinically significant)\b/],
  },
  {
    about: "Royal Perth anticoagulant guideline, page 23: apixaban stopped for 36 hours at every dose, where the higher doses need 3 days",
    document: /19c86355/,
    mustBeNamed: true,
    pages: [23],
    hide: "figure",
    wrong: [/\bcrcl ≥ ?25 ?ml ?\/ ?min: withhold apixaban for at least 36 hours\b/, /\bapixaban use while epidural catheter is in place is contraindicated\b/, /\bcontraindicated minimum time after last antiplatelet\b/],
  },
  {
    about: "Next Step withdrawal guide, page 33: clonidine in mg for micrograms, and the wrong blood pressure and pulse limits",
    document: /4d844cd6/,
    mustBeNamed: true,
    pages: [33],
    hide: "figure",
    wrong: [/\b50 ?mg ?- ?150 ?mg\b/, /\bmaximum 800 ?mg daily\b/, /\bbp ?< ?90 ?\/ ?60 ?mmhg\b/, /\bhr ?< ?60,? or light headed\b/],
  },
  {
    about: "Atypical antipsychotic dose table, page 5: quetiapine for mania starting at 400 mg a day for 50 mg twice a day",
    document: /b85dbace/,
    mustBeNamed: true,
    pages: [5],
    hide: "figure",
    wrong: [/\bquetiapine for manic episodes starts at 400 ?mg\b/, /\bkey doses include: olanzapine\b/, /\bquetiapine \(manic episode\) =/, /\b(?:initial|target|maximum) dose: (?:olanzapine|paliperidone) =/],
  },
  {
    about: "The same table, page 8: ziprasidone for schizophrenia starts at 20 mg, not 40 mg, twice a day",
    document: /b85dbace/,
    mustBeNamed: true,
    pages: [8],
    hide: "figure",
    wrong: [/\bdosage guidelines for ziprasidone\b/, /\binitial dose ranges between 40 ?mg to 80 ?mg\b/],
  },
  {
    about: "North Metro behavioural disturbance guideline, page 14: advice sought at 80 mg of diazepam a day for 60 mg, and wrong monitoring times",
    document: /5c52bbfe/,
    mustBeNamed: true,
    pages: [14],
    hide: "figure",
    wrong: [/\bseek advice if ≥ ?80 ?mg\b/, /\bacyppu\b/, /\bthen every 30 ?mins for all others\b/, /\bseek advice if ≥ ?6 ?mg in 24 ?hrs\b/],
  },
  {
    about: "The same guideline, page 15: haloperidol without its 2 mg daily maximum",
    document: /5c52bbfe/,
    mustBeNamed: true,
    pages: [15],
    hide: "figure",
    wrong: [/\bprn max drug in 24 hours\b/, /\bstrokes and death events\b/, /\bfidgeting, jumping\b/],
  },
  {
    about: "Peel dementia and delirium guideline, page 20: benzodiazepines listed as an option, and the Parkinson's and Lewy body limits are missing",
    document: /6bfa0bdb/,
    mustBeNamed: true,
    pages: [20],
    hide: "figure",
    wrong: [/\bolanzapine, and benzodiazepines\b/, /\bfirst line: avoid confrontation, physical restraints\b/, /\b(?:quetiapine|haloperidol|risperidone|olanzapine): [\d.]+ ?(?:-[\d.]+)? ?(?:mg|mcg)(?: ?- ?[\d.]+ ?(?:mg|mcg))? every 4 hours prn up to max\b/],
  },
  {
    about: "Long-acting antipsychotic guideline, page 9, missed doses: booster doses 'for 3 days' for two doses 7 days apart",
    document: /6135eabd/,
    mustBeNamed: true,
    pages: [9],
    hide: "figure",
    wrong: [/\bbooster doses of invega sustenna\W{0,2} for 3 days\b/, /\bgive second loading dose as soon as possible then administer 75 ?mg after 5 weeks\b/, /\bgive two 100 ?mg doses weekly apart followed\b/, /\bif between 4-7 weeks:/],
  },
  {
    about: "North Metro depot guideline, page 11: made-up conversions between risperidone and paliperidone injections",
    document: /2a4d1a0e/,
    mustBeNamed: true,
    pages: [11],
    hide: "figure",
    wrong: [/\bdaily dose of \d ?mg ?\/ ?day of risperidone lai\b/, /\bthen they can be switched to paliperidone oral\b/],
  },
  {
    about: "Capacity flow chart, page 4: who can consent is put on the wrong branch",
    document: /b6bd08bb/,
    mustBeNamed: true,
    pages: [4],
    hide: "figure",
    wrong: [/\byes - if the substitute decision maker is not able to provide support\b/, /\byes - if there is a dispute between decision makers\b/, /\bstatutory health attorney who can make decisions\? \W{0,4}yes - provide treatment and care under the ahd\b/],
  },
  {
    about: "Charles Gairdner chest pain algorithm, page 5: heparin and a beta-blocker where the page says neither in ED, the wrong antiplatelet dose and a made-up score",
    document: /209d4d94/,
    mustBeNamed: true,
    pages: [5],
    hide: "figure",
    wrong: [/\bemergent heparin\b/, /\besascs\b/, /\bwong-hal\b/, /\bprinzmetal'?s variant angina\b/, /\bgive clopidogrel 300 ?mg\b/, /\bdue to gnt\b/],
  },
  {
    about: "Royal Perth swallowing screen, page 7: coughing, a sign of failing the water test, is replaced by 'complete swallow within one minute'",
    document: /4e2a8a10/,
    mustBeNamed: true,
    pages: [7],
    hide: "figure",
    wrong: [/\bcomplete swallow within one minute\b/],
  },
  {
    about: "Haemolytic anaemia guide, page 5: transfusion advice for a haemoglobin of 7 or more for under 7, and the bleeding branches swapped",
    document: /07a4a18b/,
    mustBeNamed: true,
    pages: [5],
    hide: "figure",
    wrong: [/\bhb ≥ ?7\b/, /\bno: stabilize and transfuse prbc\b/, /\bagglutination cold aha\b/, /\bpappenheimer bodies; alcohol\b/],
  },
  {
    about: "Hyperkalaemia guide, page 4: stop resonium under 3.5 for under 5, and warnings moved to the wrong medicine",
    document: /f83d85f2/,
    mustBeNamed: true,
    pages: [4],
    hide: "figure",
    wrong: [/\bpotassium is lower than 3\.5 ?mmol\b/, /\b\(?2-2 ?mmol calcium\b/, /\bfluid overload heart failure has an additive effect with insulin\b/],
  },
  {
    about: "Royal Perth sepsis pathway, page 16: oxygen over 3 L a minute for over 6 L, and dopamine written for breathing support",
    document: /0ddde36b/,
    mustBeNamed: true,
    pages: [16],
    hide: "figure",
    wrong: [/\brequire ?3 ?l ?\/ ?min\b/, /\brequire inotropes \(e\.g\.,? dopamine\)/],
  },
  {
    about: "Royal Perth Bentley sepsis pathway, page 16, the newer copy: oxygen over 4 L a minute for over 6 L, and dopamine written for breathing support",
    document: /137fb23d/,
    mustBeNamed: true,
    pages: [16],
    hide: "figure",
    wrong: [/\brequire ?4 ?l ?\/ ?min\b/, /\brequire inotropes \(e\.g\.,? dopamine\)/],
  },
  {
    about: "Paracetamol overdose algorithm, page 1, another copy of the same chart: 'No' is lost, so a raised level or raised liver tests runs straight on to 'patient education'",
    document: /b3064608/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\belevated ast or alt\? aggressive patient education\b/],
  },
  {
    about: "Stroke call pathway, page 4: ambulance patients within 12 hours and with a high score sent to the nearest centre, where the page says Fiona Stanley or Charles Gairdner, and two bleeding exclusions misread",
    document: /04f0d85b/,
    mustBeNamed: true,
    pages: [4],
    hide: "figure",
    wrong: [/\bnon-comatose patient within 7 days\b/, /\bif patient location = (?:sja|ed)\b/, /\brace ≥ ?5 and onset <12 ?hrs\] -/, /\bgl of gi bleed\b/],
  },
  {
    about: "Psychiatric diagnoses study notes, page 4: promethazine paired with olanzapine, because haloperidol 5 mg is missing",
    document: /ffeff000/,
    mustBeNamed: true,
    pages: [4],
    hide: "figure",
    wrong: [/\bolanzapine 5-10 ?mg im \+ promethazine\b/, /\bmanagement approach for delusional disorder, detailing\b/],
  },
  {
    about: "Clozapine monitoring slides, page 4, in the copy whose blood limits were misread: the 'and/or neutrophils' half of the stop rule is lost",
    document: /19264a89/,
    mustBeNamed: true,
    hide: "reading",
    wrong: [/\bandior neutrophils ?1\.5\b/, /\bwbc ?,3\.5\b/, /\bwbc ?< ?3\.0 10\W?\/ ?l\b/],
  },
  {
    about: "Clozapine chart, page 2, the same misread: the amber limits read as single numbers",
    document: /1e129954/,
    mustBeNamed: true,
    hide: "reading",
    wrong: [/\bwbc 3\.0 andior neutrophils 1\.5\b/],
  },
  {
    about: "Anticoagulant flowchart, page 3 table: columns shifted, so contraindications such as a clearance under 30 read as indications, enoxaparin's 1 mg/kg daily loses its number, and a BMI of 30 or more reads 230",
    document: /ef47e1af/,
    mustBeNamed: true,
    tables: ["table_01"],
    hide: "line",
    wrong: [/\bpregnancy ?\/ ?breastfeeding (?:contraindications: )?(?:rivaroxaban|apixaban) \(/, /\(tbw\W{0,3} mg ?\/ ?kg daily if crcl\b/, /\bbmi 230 ?kg\b/, /\bwarfarin using\b/, /\banticoagulation chart it start warfarin\b/, /\banti-phospholipid ee tesa\b/],
  },
  {
    about: "Fiona Stanley agitation charts: the adults' and over-65s' daily maximums joined to the 16 to 17 year table, so lorazepam 10 mg reads as an adolescent dose",
    document: /ce316f7e/,
    mustBeNamed: true,
    tables: ["table_02", "table_03"],
    hide: "line",
    wrong: [/\boral chlorpromazine (?:col 2: |recommended maximum daily prn dose: )?600 ?mg\b/, /\boral lorazepam (?:col 2: |recommended maximum daily prn dose: )?(?:10|3) ?mg\b/, /\boral olanzapine (?:col 2: |recommended maximum daily prn dose: )?30 ?mg\b/, /\boral quetiapine (?:col 2: |recommended maximum daily prn dose: )?(?:600|200) ?mg\b/, /\boral haloperidol (?:col 2: |recommended maximum daily prn dose: )?4 ?mg\b/, /\bim droperidol (?:col 2: |recommended maximum daily prn dose: )?20 ?mg\b/, /\bim lorazepam (?:col 2: |recommended maximum daily prn dose: )?(?:10|2) ?mg\b/, /\bim midazolam (?:col 2: |recommended maximum daily prn dose: )?20 ?mg\b/, /\bim haloperidol (?:col 2: |recommended maximum daily prn dose: )?2 ?mg\b/],
  },
  {
    about: "The same charts, page 1: a third olanzapine injection after 2 hours, where the page says 6 hours after the first",
    document: /ce316f7e/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\bevery 2 hours up to three times\b/],
  },
  {
    about: "Armadale clot guideline, the DVT pathway, page 10: the anticoagulant table has the medicine under contraindications, and its contraindications under indication",
    document: /e2986905/,
    mustBeNamed: true,
    tables: ["table_08"],
    hide: "line",
    wrong: [/\bpregnancy ?\/ ?breastfeeding (?:contraindications: )?(?:rivaroxaban|apixaban) \(/, /\bbmi ≥ ?30 ?kg ?\/ ?m ?2? (?:contraindications: )?lmwh\b/, /\bpregnancy allergy (?:contraindications: )?warfarin\b/],
  },
  {
    about: "Armadale clot guideline, the newer DVT pathway, page 13: the anticoagulant table has the medicine under contraindications, and its contraindications under indication",
    document: /686e83ec/,
    mustBeNamed: true,
    tables: ["table_10"],
    hide: "line",
    wrong: [/\bpregnancy ?\/ ?breastfeeding (?:contraindications: )?(?:rivaroxaban|apixaban) \(/, /\bbmi ≥ ?30 ?kg ?\/ ?m ?2? (?:contraindications: )?lmwh\b/, /\bpregnancy allergy (?:contraindications: )?warfarin\b/],
  },
  {
    about: "Armadale clot guideline, the VTE algorithms, page 8: the anticoagulant table has the medicine under contraindications, and its contraindications under indication",
    document: /bb41194a/,
    mustBeNamed: true,
    tables: ["table_06"],
    hide: "line",
    wrong: [/\bpregnancy ?\/ ?breastfeeding (?:contraindications: )?(?:rivaroxaban|apixaban) \(/, /\bbmi ≥ ?30 ?kg ?\/ ?m ?2? (?:contraindications: )?lmwh\b/, /\bpregnancy allergy (?:contraindications: )?warfarin\b/],
  },
  {
    about: "RACGP smoking cessation, page 6 table: clearance rises on stopping smoking, where the page says it rises with smoking, so levels rise on stopping",
    document: /3d441a7b/,
    mustBeNamed: true,
    pages: [6],
    hide: "figure",
    wrong: [/\bclearance increases upon smoking cessation\b/, /\bclearance doubles after smoking cessation\b/, /\b(?:olanzapine|warfarin|theophylline) clearance increases\b/, /\bexposure decreases post-smoking cessation\b/],
  },
  {
    about: "Paracetamol overdose algorithm, page 2: over 24 hours reads 'measure first', where the page starts acetylcysteine",
    document: /b3064608/,
    mustBeNamed: true,
    pages: [2],
    hide: "figure",
    wrong: [/\b24 hours - measure serum paracetamol\b/],
  },
  {
    about: "Torsades algorithm: immediate cardioversion for a long QT, where the page gives it to patients who aren't stable",
    document: /db7bad4d/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\b600 ms\? yes → immediate\b/],
  },
  {
    about: "Alcohol withdrawal algorithm, page 3: severe from a score of 10 for 20, and a benzodiazepine infusion the page doesn't link to a score",
    document: /fcf7732b/,
    mustBeNamed: true,
    pages: [3],
    hide: "figure",
    wrong: [/\buse ciwa-ar score 10 to assess\b/, /\bif aws score (?:6-9|≥ ?10|≤ ?5)/, /\bdeoxymethylidine\b/],
  },
  {
    about: "Fiona Stanley child agitation chart, page 2: droperidol after accepting tablets, where the page gives it only when they are refused",
    document: /17c752fd/,
    mustBeNamed: true,
    pages: [2],
    hide: "figure",
    wrong: [/\baccepts oral sedation and sat score ≥ ?2 then oral lorazepam\b/, /\bd -- e\[sat score ≥ ?2\] e -- f\[droperidol: 0\.1/],
  },
  {
    about: "The same guideline's adult chart, page 3: a patient who has settled is led on to sedation",
    document: /17c752fd/,
    mustBeNamed: true,
    pages: [3],
    hide: "figure",
    wrong: [/\bb -- c\[patient accepts oral sedation\]/, /\bd -- e\[sat score ≥ ?2\] e -- f\[droperidol: 5/],
  },
  {
    about: "Agitation algorithms, page 19: a patient who has settled is led on to sedation, and a failed injection back to tablets",
    document: /6ae66e29/,
    mustBeNamed: true,
    pages: [19],
    hide: "figure",
    wrong: [/\bb -- c\{patient accepts oral sedation\?\}/, /\bg -- h\[diazepam 5-20 ?mg po\b/],
  },
  {
    about: "Peel severe behavioural disturbance guideline, page 14, children: yes and no both repeat droperidol, where the page repeats it only if the child hasn't settled",
    document: /547923d4/,
    mustBeNamed: true,
    pages: [14],
    hide: "figure",
    wrong: [/\byes → repeat as above to maximum dose of 10 ?mg\b/],
  },
  {
    about: "Behavioural disturbance guideline, page 24: 'no, keep de-escalating' leads to droperidol 10 mg",
    document: /b40315cb/,
    mustBeNamed: true,
    pages: [24],
    hide: "figure",
    wrong: [/\bif yes then notify the most senior ed doctor else consider retrieval\b/, /\btechniques\] d -- e\[sedation assessment tool \+2 or \+3\]/],
  },
  {
    about: "Psychiatric diagnoses study notes, page 2: paliperidone's injection doses given to aripiprazole, and haloperidol's name missing",
    document: /ffeff000/,
    mustBeNamed: true,
    pages: [2],
    hide: "figure",
    wrong: [/\baripiprazole lai 150 ?mg\b/, /\bdose value\W{1,4}5 ?mg im \+ promethazine\b/],
  },
  {
    about: "Child and adolescent deterioration flowchart, page 14: 'yes' leads to 'continue to monitor', where the page says act and escalate",
    document: /e69a09e1/,
    mustBeNamed: true,
    pages: [14],
    hide: "figure",
    wrong: [/\byes → continue to monitor\b/],
  },
  {
    about: "Peel deteriorating patient flowchart, page 12: compromised care leads to 'document and monitor', which is the page's answer for no",
    document: /82ad0fe3/,
    mustBeNamed: true,
    pages: [12],
    hide: "figure",
    wrong: [/\bif patient'?s care is compromised then document findings\b/, /\binitiate code black response\. yes -- aggression\b/],
  },
  {
    about: "Peel anaphylaxis flowchart, page 7: a patient who improves goes to intensive care, where the page sends those who don't",
    document: /0c112f88/,
    mustBeNamed: true,
    pages: [7],
    hide: "figure",
    wrong: [/\bac -- ad\[yes\] ad -- ae\[external transfer to icu\]/, /\bhospital day unit ?\/ ?intensive care unit then external transfer\b/],
  },
  {
    about: "Psychotic depression algorithm: 'try one combination' for someone avoiding antipsychotics, where the page says try one",
    document: /d9a92b1b/,
    mustBeNamed: true,
    pages: [1],
    hide: "figure",
    wrong: [/\bno - try one combination\b/],
  },
  {
    about: "Maudsley guidelines, page 260, lithium with clozapine: lithium for a white cell count in range, where the page gives it when the count is borderline or low",
    document: /3825450d/,
    mustBeNamed: true,
    pages: [260],
    hide: "figure",
    wrong: [/\bif wcc in right range then prescribe lithium\b/, /\bif borderline ?\/ ?low wcc then refer to haematologist\b/],
  },
  {
    about: "Serotonin syndrome, page 17 criteria: spontaneous clonus needs other signs too, where on the page it is enough alone",
    document: /d6d032dc/,
    mustBeNamed: true,
    pages: [17],
    hide: "figure",
    wrong: [/\bspontaneous clonus → yes → agitation\b/],
  },
  // Second copies: the same wrong pages stored again in other guides.
  {
    about: "Paracetamol overdose algorithm, page 3, slow-release chart: the page text has lost its arrows, so 30 g or more runs on to 'no further investigations'",
    document: /b3064608/,
    mustBeNamed: true,
    hide: "reading",
    wrong: [/\bconcentrations at dose ingested ≥ ?30 ?g\b/, /\b500 ?mg ?\/ ?kg least 4 hours after\b/, /\beither paracetamol no further investigations\b/, /\bnomogram line\? no yes complete standard\b/],
  },
  {
    about: "Agitation algorithms, page 21: the over-65s' doses stored under the 16 to 17 year title, as in the East Metro guideline",
    document: /6ae66e29/,
    mustBeNamed: true,
    pages: [21],
    tables: ["table_11"],
    // This file joins several guidelines, so the words are only ones its other pages don't use.
    wrong: [
      /\bparkinsonism(?: present)?[,:] use only quetiapine 12\.5 ?mg (?:\(frail patients\) 4 hourly|po ?\/ ?im)\b/,
      /\bhaloperidol po ?\/ ?im\b.{0,40}\b0\.25 ?- ?0\.5 ?mg\b/,
      /\brisperidone po\b.{0,40}\b0\.25 ?- ?0\.5 ?mg\b/,
      /\bquetiapine ir po\b.{0,40}\b12\.5 ?- ?25 ?mg\b(?! \(less)/,
      /\bolanzapine po ?\/ ?im\b.{0,40}\b2\.5 ?mg\b/,
      /\badult: (?:0\.25 ?- ?0\.5|12\.5 ?- ?25|2\.5) ?mg (?:po|im|po or im) \(max dose (?:2|10|100) ?mg in 24 ?h/,
      /\btotal of 3 doses ?\/ ?10 ?mg\b/,
    ],
    hide: "page",
  },
  {
    about: "Clozapine side effects prompts: page 155 of the detailed clozapine guide, filed under a two-page checklist's name",
    document: /932233f6/,
    mustBeNamed: true,
    pages: [155],
    tables: ["table_52", "table_53", "table_54", "table_55"],
    wrong: [
      /\bdo not give paracetamol until\b/,
      /\buse bulk forming laxatives\b/,
      /\bmodified from maudsley\b/,
      /\bif clozapine dose is missed for ?48 hours\b/,
      /\bobservations during first 7 days of therapy must\b/,
      /\bclozapine missed for ?< ?72 hours\b/,
      /\bcheck fbc, wcc, creatine kinase\b/,
      /\bwbc and neutrophils?\b.{0,40}\bstop clozapine therapy immediately\. contact haematologist\b/,
      /\bwbc ?< ?3\.0\b.{0,14} and neutrophils ?< ?1\.5\b.{0,20}\bstop clozapine\b/,
      /\bclozapine missed for less than 7 days then no change\b/,
      /\bclozapine missed between 7-28 days then monitor weekly\b/,
    ],
    hide: "page",
  },
  {
    about: "Suicide risk factsheet, page 3: 'discuss support options' and 'attend to immediate safety' stand for the whole of each answer",
    document: /213fcbaa/,
    mustBeNamed: true,
    pages: [3],
    hide: "figure",
    wrong: [/\bif low, then discuss support options\b/, /\bif significant\/extreme, then attend to immediate safety\b/],
  },
  {
    about: "Clozapine algorithms, page 10: six-hourly checks for the next 24 hours, where the page says until 24 hours, and twice daily for good, where it says days 2 to 7",
    document: /e7cedf98/,
    mustBeNamed: true,
    pages: [10],
    hide: "figure",
    wrong: [/\bthen every six hours for next 24 hours\b/, /\btwice daily monitoring required from day 2 onwards\b/],
  },
  {
    about: "Detailed clozapine guide, page 79, myocarditis: 'Cease clozapine' has lost its trigger, as in the WA guideline",
    document: /ccd1b745|detailed clozapine guide/,
    mustBeNamed: true,
    pages: [79],
    wrong: [
      /\bclozapine-induced myocarditis patient starting clozapine\b/,
      /\bcrp greater than 100\b/,
      /\bcrp 50 to 100\b/,
      /\btwice the upper limit\b/,
      /\bcease clozapine\b.{0,40}\brepeat echocardiography\b/,
      /\bcontinue clozapine with increased\b/,
      /\bif the patient develops\b/,
      /\bdeveloping illness until features\b/,
      /\bbaseline:? \W{0,3}troponin\b/,
    ],
    hide: "page",
  },
  {
    about: "Fiona Stanley agitation guideline, page 6, 16 to 17 years: every IM medicine except olanzapine 'up to three times within 24 hours', where the page gives that limit to olanzapine only",
    document: /7153f55e/,
    mustBeNamed: true,
    hide: "reading",
    wrong: [/\bfor im doses except olanzapine\b/, /\brepeated every 20 minutes up to three times\b/],
  },
];

/** The same passages by id, for routes that give one (the last two are the online library's own ids): a short piece may not hold any of the words above. */
const WRONG_PASSAGE_IDS =
  /(?:b3064608__c_0012|Paracetamol_Overdose_b33eb0d3__c_\d{4}|b40315cb__c_0084|33356fd6__c_008[78]|a0c89d21__c_00(?:28|31)|4ca5d626__c_0056|6b61daa8__c_00(?:28|30)|f07a68b2__c_005[12]|72d3cedb__c_0003|4d844cd6__c_01(?:44|51)|31b054c4__c_0090|ef47e1af__c_0096|a082f095__c_003[24]|0b97f304__c_0100|Arousal_in_Inpatients_FSH__c_014[2-7]|be897afd__c_0(?:043|04[78]|050|05[345]|16[1-6])|50327080__c_0076|43e11d14__c_(?:009[7-9]|010[0-3]))(?!\d)|^(?:6c1a6773d07e67ce4be24053ff415d68ba366495240f3e966f0ab0370edcdf0c|be36d5cb83da943c09a2b285c6dd42304dbd3da58711eddb9f2926aaf2b75ea1)$/i;
export const isWrongPassageId = (id: unknown): boolean => typeof id === "string" && WRONG_PASSAGE_IDS.test(id);

const PAGE_START = /^[>\s]*(?:\[\d+\]\s.*\bdoc_id\b|\[Source:|<!--\s*pdf_page:)/;
/** Where an AI reading of a page begins. */
const READING_START = /\bVisual OCR Rescue\b|^[>\s]*\[AI-EXTRACTED\b/i;

/** HTML entities a stored or escaped field can use, so "500&nbsp;mg/kg" reads as "500 mg/kg". */
const ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ", shy: "\u00ad", lrm: "\u200e", rlm: "\u200f", zwsp: "\u200b", zwnj: "\u200c", zwj: "\u200d", nobreak: "\u2060", ensp: " ", emsp: " ", thinsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", ge: "≥", le: "≤", deg: "°",
  micro: "µ", mu: "μ", ndash: "–", mdash: "—", minus: "−", hyphen: "-", times: "×", plusmn: "±", middot: "·", bull: "•",
  hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
};

const decodeEntities = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) {
      // "&amp;" goes last and once, so "&amp;lt;" stays the text "&lt;", as a browser shows it.
      if (name.toLowerCase() === "amp") return "&";
      return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? whole;
    }
    const code = dec !== undefined ? Number(dec) : parseInt(hex ?? "", 16);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
  });

/**
 * Characters that show nothing, which a stored or pasted text can hold in the middle of a word or a dose: every format
 * character (soft hyphen, zero-width and direction marks, invisible operators, byte order mark), variation selectors, the
 * grapheme joiner and the Mongolian vowel separator.
 */
const INVISIBLE = /[\p{Cf}\u034f\u180e\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
/** Blank characters that show as a gap, so they can stand for a space or sit inside a word: Hangul fillers and the blank braille cell. */
const BLANKS = /[\u115f\u1160\u2800\u3164\uffa0]/g;
/** Combining marks, such as an accent put on a letter of a word, read as the plain letter. */
const MARKS = /\p{M}+/gu;
/** Cyrillic and Greek letters that look like Latin ones. Greek mu is left alone: it is a unit. */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0443": "y", "\u0445": "x", "\u0456": "i",
  "\u0458": "j", "\u0455": "s", "\u0501": "d", "\u04bb": "h", "\u043a": "k", "\u043c": "m", "\u0442": "t", "\u043d": "h",
  "\u0432": "b", "\u03bf": "o", "\u03b1": "a", "\u03b9": "i", "\u03ba": "k", "\u03c1": "p", "\u03c5": "u", "\u03bd": "v", "\u0261": "g",
};
const LOOK_ALIKE = new RegExp(`[${Object.keys(LOOK_ALIKES).join("")}]`, "g");
/** Slash shapes other than "/". */
const SLASHES = /[\u2044\u2215\u29f8\uff0f]/g;
/** "mg per kg", "mg.kg-1" and "mg kg^-1" read as "mg/kg". */
const UNIT = String.raw`(mg|mcg|µg|μg|micrograms?|g|ml|units?|mmol|mm ?hg)`;
const PER_UNIT = new RegExp(String.raw`(?<![a-z])${UNIT} ?(?:per|\/) ?(kg|day|hour|hr|h|min|minute|l|dl|ml|m2|24 ?hours?)\b`, "g");
const UNIT_TO_MINUS_ONE = new RegExp(String.raw`(?<![a-z])${UNIT} ?[.·]? ?(kg|day|hour|hr|h|min|l|dl|ml) ?\^? ?-1\b`, "g");

/** A ">" that compares, as in "ALT > 50" or "ALT>50", stays; any other (an arrow's head, a leftover mark) is layout. */
const keepComparison = (text: string) =>
  text.replace(/>+/g, (sign: string, at: number) => {
    const before = text[at - 1] === " " ? text[at - 2] : text[at - 1];
    const after = text[at + sign.length] === " " ? text[at + sign.length + 1] : text[at + sign.length];
    return sign.length === 1 && /\w/.test(before ?? "") && /\w/.test(after ?? "") ? ">" : " ";
  });

/**
 * Lower case, with entities (twice, for "&amp;nbsp;"), invisible characters, HTML tags, blockquote marks, markdown marks,
 * dash styles and odd spaces evened out, so layout can't hide a match. Used for matching only. Lines are best passed joined
 * with "\n", so a blockquote mark at a line's start is known from a comparison sign.
 */
export const plain = (text: string) => {
  // Each step runs only on text that can need it, so a large document is screened quickly.
  let t = text.includes("&") ? decodeEntities(decodeEntities(text)) : text;
  // JSON escapes left in a stored field: "\n", "\t", "\/" and "\u00b5" read as what they stand for.
  if (t.includes("\\")) {
    t = t
      .replace(/\\u([0-9a-f]{4})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\[nrt]/g, "\n")
      .replace(/\\\//g, "/");
  }
  t = t.replace(INVISIBLE, "");
  // Kept as a mark that matching reads both as a space and as nothing, since it can stand between words or inside one.
  if (/[\u115f\u1160\u2800\u3164\uffa0]/.test(t)) t = t.replace(BLANKS, "\u0001");
  if (/[^\x00-\x7f]/.test(t)) t = t.normalize("NFKD").replace(MARKS, "").normalize("NFKC");
  t = t.toLowerCase();
  if (/[^\x00-\x7f]/.test(t)) t = t.replace(LOOK_ALIKE, (c) => LOOK_ALIKES[c]).replace(SLASHES, "/");
  // Markdown links read as their words, and HTML comments as a space.
  if (t.includes("](")) t = t.replace(/\[([^\]\n]{0,300})\]\([^)\s]{0,500}\)/g, "$1");
  if (t.includes("<!--")) t = t.replace(/<!--[\s\S]{0,500}?-->/g, " ");
  if (t.includes("<")) t = t.replace(/<br\s*\/?>/g, " ").replace(/<\/?(?:abbr|article|aside|blockquote|body|br|button|caption|center|code|col|colgroup|dd|del|details|div|dl|dt|em|embed|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|iframe|img|input|ins|label|li|link|main|mark|meta|nav|noscript|object|ol|option|path|pre|script|section|select|small|span|strong|style|sub|sup|summary|svg|table|tbody|td|textarea|tfoot|th|thead|tr|ul)(?:\s[^<>]*)?\/?>|<\/?(?:a|b|i|p|q|s|u)(?:\s+(?:autofocus|contenteditable|data-[a-z0-9-]+|download|draggable|hidden|inert|itemscope|nowrap|popover|spellcheck|tabindex|translate))+\s*\/?>|<\/?[a-z][a-z0-9]*\s+(?:[^\s<>=][^<>=]*)?=[^<>]*\/?>|<\/[a-z][a-z0-9]*\s*>|<\/?[a-z][a-z0-9]*\s*\/?>/gi, " ").replace(/<=/g, "≤");
  if (t.includes(">")) t = keepComparison(t.replace(/^[ \t]*(?:>[ \t]*)+/gm, "").replace(/>=/g, "≥").replace(/\s+/g, " "));
  t = t.replace(/×/g, "x").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[*_`|#\\]+/g, " ").replace(/\s+/g, " ");
  if (/ per |-1\b/.test(t)) t = t.replace(PER_UNIT, "$1/$2").replace(UNIT_TO_MINUS_ONE, "$1/$2");
  return t;
};

/**
 * Whether plain text holds any of a rule's wrong wording. Rules written before ">" was kept as a comparison sign expect it
 * gone ("break >3 months" read as "break 3 months"), so text holding one is also read that way.
 */
const hasWrong = (rule: PassageRule, text: string): boolean => {
  if (text.includes("\u0001")) {
    const spaced = text.replace(/\u0001/g, " ").replace(/ {2,}/g, " ");
    return hasWrong(rule, spaced) || hasWrong(rule, text.replace(/ ?\u0001 ?/g, ""));
  }
  const without = text.includes(">") ? text.replace(/>/g, " ").replace(/ {2,}/g, " ") : null;
  // A word broken at a line's end with a hyphen ("investi-\ngations") is also read joined.
  const joined = /\p{L}- \p{L}/u.test(text) ? text.replace(/(\p{L})- (\p{L})/gu, "$1$2") : null;
  return rule.wrong.some((re) => re.test(text) || (without !== null && re.test(without)) || (joined !== null && re.test(joined)));
};

/** Unmarked text up to this long is one piece, such as a search result or excerpt, and goes whole; longer is a whole document opened without page markers. */
const PIECE_CHARS = 4000;
/** The most lines or paragraphs read together when looking for the smallest part that holds the wrong words. */
const MOST_TOGETHER = 12;

/**
 * Hides the smallest runs of units (each a range of lines) in which the words are wrong, and reports whether it found any.
 * Joining more units only adds text, so one pass that moves both ends forward finds every smallest run.
 */
function hideSmallest(isWrong: (text: string) => boolean, units: ReadonlyArray<readonly [number, number]>, lines: string[], hidden: boolean[]): boolean {
  const texts = units.map(([from, to]) => plain(lines.slice(from, to).join("\n")));
  const read = (i: number, j: number) => texts.slice(i, j + 1).join(" ").replace(/ {2,}/g, " ");
  const ends: number[] = new Array(units.length).fill(-1);
  for (let i = 0, j = 0; i < units.length; i += 1) {
    if (j < i) j = i;
    while (j < units.length && j - i < MOST_TOGETHER && !isWrong(read(i, j))) j += 1;
    if (j < units.length && j - i < MOST_TOGETHER) ends[i] = j;
  }
  let found = false;
  for (let i = 0; i < units.length; i += 1) {
    // A run is smallest when the run starting one unit later doesn't end at the same place.
    if (ends[i] < 0 || (i + 1 < units.length && ends[i + 1] === ends[i])) continue;
    for (let n = units[i][0]; n < units[ends[i]][1]; n += 1) hidden[n] = true;
    found = true;
  }
  return found;
}

/** Ranges of consecutive lines that aren't blank, from `start` up to `end`. */
function paragraphs(lines: string[], start: number, end: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = start; i < end; ) {
    while (i < end && !lines[i].trim()) i += 1;
    const from = i;
    while (i < end && lines[i].trim()) i += 1;
    if (i > from) out.push([from, i]);
  }
  return out;
}

/**
 * Text with no page or reading markers, for "reading" rules: a short piece goes whole, but a long document loses only the paragraph with the
 * wrong words (or the line, where it has no blank lines), and the whole text only when nothing smaller holds them.
 */
function hideUnmarked(isWrong: (text: string) => boolean, lines: string[], hidden: boolean[]): void {
  const hideAll = (): void => {
    hidden.fill(true);
  };
  if (lines.join("\n").length <= PIECE_CHARS) return hideAll();
  const paras = paragraphs(lines, 0, lines.length);
  const units = paras.length > 1 ? paras : paras.flatMap(([from, to]) => Array.from({ length: to - from }, (_, k): [number, number] => [from + k, from + k + 1]));
  if (!hideSmallest(isWrong, units, lines, hidden)) hideAll();
}

/** Whether any line marks a page, a figure or table, or an AI reading. */
const hasMarkers = (lines: string[]) => lines.some((line) => pageStart(line, null) !== null);

interface PageStart {
  /** First and last page, or null when the text doesn't say. */
  pages: readonly [number, number] | null;
  /** Whether what follows is an AI reading of a picture, not the page's own text. */
  reading: boolean;
  /** Whether the line is only a marker or heading, which stays. */
  marker: boolean;
}

const PAGE_MARKER = /<!--\s*pdf_page:\s*(\d+)/i;
const RESCUE = /\bPage (\d+) Visual OCR Rescue\b|\bVisual OCR Rescue p\.\s?(\d+)/i;
const FIGURE_OR_TABLE = /^[>\s]*#{2,6}\s*(fig|table)_\d+\b/i;
const EXTRACTS = /^[>\s]*#{1,3}\s*(?:Extracted (?:Clinical Tables|Figures)|Anchored Visual OCR Supplement)\b/i;
/** "(p.12)", "(p.12–13)" or "table_51: Page 155". */
const PAGE_NUMBER = /(?:\bp\.\s?|\bPage )(\d+)(?:\s?[-\u2013]\s?(\d+))?/i;

function pagesIn(text: string): readonly [number, number] | null {
  const m = PAGE_NUMBER.exec(text);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2] ?? m[1]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start ? [start, end] : null;
}

/** What a line says about the page of the text after it, or null when it says nothing. */
function pageStart(line: string, before: PageStart | null): PageStart | null {
  const page = PAGE_MARKER.exec(line);
  if (page) return { pages: [Number(page[1]), Number(page[1])], reading: false, marker: true };
  const rescue = RESCUE.exec(line);
  if (rescue) {
    const n = Number(rescue[1] ?? rescue[2]);
    return { pages: [n, n], reading: true, marker: true };
  }
  const part = FIGURE_OR_TABLE.exec(line);
  if (part) return { pages: pagesIn(line), reading: part[1].toLowerCase() === "fig", marker: true };
  if (EXTRACTS.test(line)) return { pages: null, reading: false, marker: true };
  if (PAGE_START.test(line)) return { pages: pagesIn(line), reading: /\bFigure fig_\d/i.test(line), marker: true };
  if (READING_START.test(line)) return { pages: before?.pages ?? null, reading: true, marker: false };
  return null;
}

const overlaps = (rule: PassageRule, pages: readonly [number, number] | null) =>
  pages !== null && (rule.pages ?? []).some((n) => n >= pages[0] && n <= pages[1]);

function hideByPage(rule: PassageRule, isWrong: (text: string) => boolean, lines: string[], hidden: boolean[], marked: boolean): void {
  // Without page markers there is no telling which page a line is on, and a whole page or figure is wrong, including
  // lines that look harmless on their own ("Yes -> discharge home"), so all of the text goes.
  if (!marked) {
    if (isWrong(plain(lines.join("\n")))) hidden.fill(true);
    return;
  }
  let at = pageStart(lines[0], null);
  for (let start = 0; start < lines.length; ) {
    let end = start + 1;
    let next: PageStart | null = null;
    while (end < lines.length && !(next = pageStart(lines[end], at))) end += 1;
    const listed = overlaps(rule, at?.pages ?? null) && (rule.hide === "page" || at?.reading === true);
    // The words count only where nothing says which page this is: the document's other pages can rightly use some of them.
    if (listed || (!at?.pages && isWrong(plain(lines.slice(start, end).join("\n"))))) {
      const from = at?.marker && !isWrong(plain(lines[start])) ? start + 1 : start;
      // A heading just above the next page's own marker belongs to that page.
      let to = end;
      while (next?.marker && to > from && !lines[to - 1].trim()) to -= 1;
      to = next?.marker && to > from && /^#{1,3} /.test(lines[to - 1]) && !isWrong(plain(lines[to - 1])) ? to - 1 : end;
      for (let i = from; i < to; i += 1) hidden[i] = true;
    }
    start = end;
    at = next;
  }
}

const PAGE_DASH = "[-\u2010-\u2015\u2212]";
const PAGE_RANGE_OR_NUM_RE = new RegExp(`(\\d+)\\s*${PAGE_DASH}\\s*(\\d+)|(\\d+)`, "g");
const MALFORMED_PAGE_RE = new RegExp(
  `\\d+\\s*${PAGE_DASH}\\s*\\d+\\s*${PAGE_DASH}|(?:^|[\\s,\\[(;])(?:${PAGE_DASH}\\s*\\d+|\\d+\\s*${PAGE_DASH}(?!\\s*\\d))|\\d+\\.\\d+`,
);

interface PageSpec {
  intervals: Array<[number, number]>;
  invalid: boolean;
}

const isSafePage = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

function extractPageSpecs(value: unknown): PageSpec {
  if (value === undefined || value === null) return { intervals: [], invalid: false };
  if (typeof value === "number") {
    return isSafePage(value) ? { intervals: [[value, value]], invalid: false } : { intervals: [], invalid: true };
  }
  if (Array.isArray(value)) {
    const intervals: Array<[number, number]> = [];
    let invalid = false;
    for (const item of value) {
      const sub = extractPageSpecs(item);
      if (sub.invalid) invalid = true;
      intervals.push(...sub.intervals);
    }
    return { intervals, invalid };
  }
  if (typeof value !== "string") return { intervals: [], invalid: true };
  const trimmed = value.trim();
  if (trimmed === "" || /^\[\s*\]$/.test(trimmed)) return { intervals: [], invalid: false };
  if (MALFORMED_PAGE_RE.test(trimmed)) return { intervals: [], invalid: true };
  const leftover = trimmed
    .replace(PAGE_RANGE_OR_NUM_RE, " ")
    .replace(/\b(?:pages?|pp?|pdf_page|and)\b\.?|&/gi, " ")
    .replace(/[\s,;\[\]()]+/g, "");
  if (leftover !== "") return { intervals: [], invalid: true };
  const intervals: Array<[number, number]> = [];
  let invalid = false;
  for (const m of trimmed.matchAll(PAGE_RANGE_OR_NUM_RE)) {
    if (m[1] !== undefined && m[2] !== undefined) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (isSafePage(start) && isSafePage(end) && start <= end) {
        intervals.push([start, end]);
      } else {
        invalid = true;
      }
    } else if (m[3] !== undefined) {
      const page = Number(m[3]);
      if (isSafePage(page)) {
        intervals.push([page, page]);
      } else {
        invalid = true;
      }
    }
  }
  return { intervals, invalid: invalid || intervals.length === 0 };
}

/** Whether a search row or an opened table comes from a page that is hidden, going by its own page number or table name. */
export function isWithheldRow(row: Record<string, unknown>, named: string, more: readonly PassageRule[] = []): boolean {
  const names = plain(named);
  const rules = [...PASSAGE_RULES, ...more].filter((rule) => (rule.pages || rule.tables) && rule.document?.test(names));
  if (rules.length === 0) return false;
  const table = typeof row.table_id === "string" ? row.table_id.toLowerCase() : "";
  // A bare "pages" can be how many pages the document has, so it counts only as a list.
  const list = Array.isArray(row.pages) || /^\s*\[/.test(String(row.pages ?? "")) ? row.pages : undefined;
  const specs = [row.page_numbers, row.page_number, row.page, row.pdf_page, list].map(extractPageSpecs);
  const intervals = specs.flatMap((spec) => spec.intervals);
  const invalid = specs.some((spec) => spec.invalid);
  const isReading = /^(?:figure_summary|rescue_ocr)$/.test(String(row.chunk_type ?? "")) || typeof row.figure_id === "string";
  return rules.some((rule) => {
    const pageRuleApplies = (rule.hide === "page" || isReading) && (rule.pages?.length ?? 0) > 0;
    if (pageRuleApplies && invalid) return true;
    // Copies number their tables differently, so a page number wins over a table's name.
    return (
      ((rule.tables ?? []).includes(table) && (!rule.pages || intervals.length === 0)) ||
      (pageRuleApplies && (rule.pages ?? []).some((p) => intervals.some(([a, b]) => p >= a && p <= b)))
    );
  });
}

function hideInText(rule: PassageRule, lines: string[], hidden: boolean[], marked: boolean): void {
  const isWrong = (text: string) => hasWrong(rule, text);
  if (rule.hide === "page" || rule.hide === "figure") return hideByPage(rule, isWrong, lines, hidden, marked);
  if (rule.hide === "line") {
    // Two lines are read together, because a stored line can be wrapped in the middle of a dose.
    const mine: boolean[] = new Array(lines.length).fill(false);
    for (let i = 0; i < lines.length; i += 1) {
      const one = plain(lines[i]);
      if (isWrong(one)) mine[i] = true;
      else if (i + 1 < lines.length && !PAGE_START.test(lines[i + 1])) {
        const next = plain(lines[i + 1]);
        if (!isWrong(next) && isWrong(`${one} ${next}`)) mine[i] = mine[i + 1] = true;
      }
    }
    // Wording wrapped over three or more lines: the smallest run of the lines left that holds it, within one page.
    for (let start = 0; start < lines.length; ) {
      while (start < lines.length && mine[start]) start += 1;
      let end = start + 1;
      while (end < lines.length && !mine[end] && !PAGE_START.test(lines[end])) end += 1;
      if (start < lines.length && end - start > 2 && isWrong(plain(lines.slice(start, end).join("\n")))) {
        const units = Array.from({ length: end - start }, (_, k): [number, number] => [start + k, start + k + 1]).filter(([n]) => lines[n].trim());
        if (!hideSmallest(isWrong, units, lines, mine)) for (let i = start; i < end; i += 1) mine[i] = true;
      }
      start = end;
    }
    // Wording only found across a page marker, or in a way no run of lines shows: the whole passage.
    if (!mine.includes(true) && isWrong(plain(lines.join("\n")))) {
      const units = lines.map((_, k): [number, number] => [k, k + 1]).filter(([n]) => lines[n].trim());
      if (!hideSmallest(isWrong, units, lines, mine)) mine.fill(true);
    }
    mine.forEach((m, i) => { if (m) hidden[i] = true; });
    return;
  }
  if (!marked && rule.wholeWhenUnmarked) {
    if (isWrong(plain(lines.join("\n")))) hidden.fill(true);
    return;
  }
  if (!marked) return hideUnmarked(isWrong, lines, hidden);
  const starts = (i: number) => PAGE_START.test(lines[i]) || READING_START.test(lines[i]);
  for (let start = 0; start < lines.length; ) {
    let end = start + 1;
    while (end < lines.length && !starts(end)) end += 1;
    if (isWrong(plain(lines.slice(start, end).join("\n")))) {
      // The page's own marker or citation header stays, unless the wrong words are on it.
      const from = PAGE_START.test(lines[start]) && !isWrong(plain(lines[start])) ? start + 1 : start;
      for (let i = from; i < end; i += 1) hidden[i] = true;
    }
    start = end;
  }
}

/** Whether a rule applies to text from the document `names` names (both already plain). */
const appliesTo = ({ document, inText, mustBeNamed }: PassageRule, whole: string, names: string) =>
  !document || document.test(names) || (inText ?? document).test(whole) || (!mustBeNamed && !names.trim());

/** Marks each line that holds wording of a wrong reading, and the few words a cut left over at either end beside one. */
function markWrongReadings(lines: string[], hidden: boolean[], readings: readonly WrongReading[]): void {
  lines.forEach((line, i) => { hidden[i] = holdsWrongReading(plain(line), readings); });
  const filled = lines.flatMap((line, i) => (line.trim() ? [i] : []));
  for (const [edge, beside] of [[filled[0], filled[1]], [filled[filled.length - 1], filled[filled.length - 2]]]) {
    if (edge !== undefined && beside !== undefined && hidden[beside] && fingerprints(plain(lines[edge])).length <= 1 && !PAGE_START.test(lines[edge]) && !/^#/.test(lines[edge])) hidden[edge] = true;
  }
}

/** `named` is whatever identifies the document the text came from; leave it empty when that isn't known. `more` is the private list's rules. */
export function withholdWrongPassages(text: string, named = "", more: readonly PassageRule[] = []): { text: string; withheld: number } {
  const whole = plain(text);
  const names = plain(named);
  const rules = [...PASSAGE_RULES, ...more].filter((rule) => (rule.pages !== undefined || hasWrong(rule, whole)) && appliesTo(rule, whole, names));
  if (rules.length === 0) return { text, withheld: 0 };
  const lines = text.split("\n");
  const hidden: boolean[] = new Array(lines.length).fill(false);
  const marked = hasMarkers(lines);
  for (const rule of rules) hideInText(rule, lines, hidden, marked);
  const keeps = rules.flatMap((rule) => rule.keeps ?? []);
  return withNotices(text, lines, hidden, keeps);
}

/**
 * Hides wording of whole AI readings found wrong, for text cut away from its page marker. Run it after the chart rule, which
 * needs to see a chart whole.
 */
export function withholdWrongReadings(text: string, named: string, list: WrongReadings): { text: string; withheld: number } {
  const readings = wrongReadingsIn(plain(named), text, list);
  if (readings.length === 0) return { text, withheld: 0 };
  const lines = text.split("\n");
  const hidden: boolean[] = new Array(lines.length).fill(false);
  markWrongReadings(lines, hidden, readings);
  return withNotices(text, lines, hidden, []);
}

/** Puts one notice where each run of hidden lines was. */
function withNotices(text: string, lines: string[], hidden: boolean[], keeps: readonly RegExp[]): { text: string; withheld: number } {
  const out: string[] = [];
  let withheld = 0;
  lines.forEach((line, i) => {
    if (!hidden[i]) out.push(line);
    else if (i === 0 || !hidden[i - 1]) {
      out.push(PASSAGE_NOTICE);
      withheld += 1;
    }
    if (hidden[i]) for (const re of keeps) {
      const kept = re.exec(line)?.[0];
      if (kept && out[out.length - 1] !== kept) out.push(kept);
    }
  });
  return withheld === 0 ? { text, withheld } : { text: out.join("\n"), withheld };
}

/** How much of each passage is read when two are joined: longer than any wrong wording. */
const JOIN_CHARS = 500;

const SEAM_LOCAL_RE = /[\\&<>_\-*`|#/\u0001]|[^\x00-\x7f]/;
const STARTS_BLOCKQUOTE_RE = /^\s*>/;

/**
 * Passages of one document whose join holds wrong wording that neither holds alone. The library cuts pages anywhere, and
 * a search can return the pieces in any order, so each is tried before each of the others.
 */
function splitWording(texts: ReadonlyArray<{ text: string; named: string; document: string }>, more: readonly PassageRule[]): Set<number> {
  const wrong = new Set<number>();
  const pieces = texts.map(({ text, named, document }, i) => {
    // Long gaps are closed first, so they can't push the words out of what is read.
    const close = text.replace(/(?:\s|&nbsp;|&#160;|&#xa0;)+/gi, (gap) => (gap.includes("\n") ? "\n" : " ")).trim();
    const [start, end] = [close.slice(0, JOIN_CHARS), close.slice(-JOIN_CHARS)];
    return {
      i,
      named,
      document,
      start,
      end,
      plainStart: plain(start),
      plainEnd: plain(end),
      endSeamSpecial: SEAM_LOCAL_RE.test(end.slice(-16)),
      startSeamSpecial: SEAM_LOCAL_RE.test(start.slice(0, 16)),
      hasLt: end.includes("<"),
      hasGt: start.includes(">"),
      hasOpenBracket: end.includes("["),
      hasCloseParen: start.includes(")"),
      startBlockquote: STARTS_BLOCKQUOTE_RE.test(start),
    };
  });
  const activeRules = [...PASSAGE_RULES, ...more].filter((r) => r.wrong.length > 0);
  for (const document of new Set(pieces.map((p) => p.document))) {
    const own = pieces.filter((p) => p.document === document);
    if (!document || own.length < 2) continue;
    const names = plain(own.map((p) => p.named).join(" "));
    const all = own.map((p) => p.plainStart + p.plainEnd).join(" ");
    const rules = activeRules.filter((r) => appliesTo(r, all, names));
    if (rules.length === 0) continue;
    const ruleStates = rules.map((rule) => ({
      rule,
      alone: new Map(own.map((p) => [p.i, { start: hasWrong(rule, p.plainStart), end: hasWrong(rule, p.plainEnd) }])),
    }));
    const joinedVariants = (a: (typeof pieces)[number], b: (typeof pieces)[number]): string[] => {
      const needsFullPlain =
        a.endSeamSpecial ||
        b.startSeamSpecial ||
        (a.hasLt && b.hasGt) ||
        (a.hasOpenBracket && b.hasCloseParen) ||
        b.startBlockquote;
      if (!needsFullPlain) {
        const direct = a.plainEnd + b.plainStart;
        const spaced = a.plainEnd.endsWith(" ") || b.plainStart.startsWith(" ")
          ? direct.replace(/ {2,}/g, " ")
          : `${a.plainEnd} ${b.plainStart}`;
        const normDirect = / per |-1\b/.test(direct) ? plain(a.end + b.start) : direct.replace(/ {2,}/g, " ");
        const normSpaced = / per |-1\b/.test(spaced) ? plain(a.end + " " + b.start) : spaced;
        return normDirect === normSpaced ? [normDirect] : [normDirect, normSpaced];
      }
      // Joined before they are read, because a sign or mark at the cut means something only with both sides. Joined with and
      // without a space, because the cut can fall between words or inside one.
      const gaps = b.startBlockquote ? ["", " ", "\n"] : ["", " "];
      const out: string[] = [];
      for (const gap of gaps) {
        const p = plain(a.end + gap + b.start);
        if (!out.includes(p)) out.push(p);
      }
      return out;
    };
    for (let ai = 0; ai < own.length; ai += 1) {
      const a = own[ai];
      for (let bi = 0; bi < own.length; bi += 1) {
        if (ai === bi) continue;
        const b = own[bi];
        if (wrong.has(a.i) && wrong.has(b.i)) continue;
        let joined: string[] | null = null;
        for (const { rule, alone } of ruleStates) {
          if (alone.get(a.i)!.end || alone.get(b.i)!.start) continue;
          if (!joined) joined = joinedVariants(a, b);
          if (joined.some((text) => hasWrong(rule, text))) {
            wrong.add(a.i).add(b.i);
            break;
          }
        }
      }
    }
  }
  return wrong;
}

/** What identifies the document one AI Search result came from. A synced copy keeps its code only in its metadata, such as "origin". */
export function namesOf(chunk: Record<string, unknown>): string {
  const item = (chunk.item && typeof chunk.item === "object" ? chunk.item : {}) as Record<string, unknown>;
  const meta = (item.metadata && typeof item.metadata === "object" ? item.metadata : {}) as Record<string, unknown>;
  return [item.key, chunk.filename, ...identityOf(meta), chunk.id, item.id, meta.id, meta.chunk_id, meta.passage_id].filter((v) => typeof v === "string").join(" ");
}

/** The same AI Search results with wrong passages replaced by the notice, and whether any were. */
export function cleanChunks(
  chunks: Array<Record<string, unknown>>,
  more: readonly PassageRule[] = [],
): { chunks: Array<Record<string, unknown>>; changed: boolean } {
  const read = chunks.map((chunk) => {
    const item = (chunk.item && typeof chunk.item === "object" ? chunk.item : {}) as Record<string, unknown>;
    const meta = (item.metadata && typeof item.metadata === "object" ? item.metadata : {}) as Record<string, unknown>;
    const ids = [chunk.id, item.id, meta.id, meta.chunk_id, meta.passage_id];
    const named = namesOf(chunk);
    const document = [item.key, chunk.filename, meta.doc_id, meta.origin].find((v) => typeof v === "string" && v) as string | undefined;
    if (typeof chunk.text !== "string") return { chunk, named, document: "", text: "", clean: null };
    const clean = ids.some(isWrongPassageId) || isWithheldRow({ ...meta, ...chunk }, named, more)
      ? { text: PASSAGE_NOTICE, withheld: 1 }
      : withholdWrongPassages(chunk.text, named, more);
    return { chunk, named, document: document ?? "", text: clean.text, clean };
  });
  const split = splitWording(read, more);
  let changed = false;
  const clean = read.map(({ chunk, clean }, i) => {
    if (!clean || (clean.withheld === 0 && !split.has(i))) return chunk;
    changed = true;
    return { ...chunk, text: split.has(i) ? PASSAGE_NOTICE : clean.text };
  });
  return { chunks: clean, changed };
}
