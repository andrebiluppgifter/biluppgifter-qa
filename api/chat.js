// Vercel Edge Function — discovery chatbot för Biluppgifter API-prospekt.
// Driver en kvalificerande konversation och plockar slutligen email/namn/roll.
// Tvingar live-retrieval av båda OpenAPI-specerna så alla påståenden om vad
// vår data innehåller är grundade i den faktiska speccen istället för minnet.

export const config = {
  runtime: 'edge',
};

// ============ OpenAPI spec retrieval (med cache) ============

// API-version väljs i appen (v1/v2/v3) och skickas som api_version i requesten.
const API_VERSIONS = [1, 2, 3];
const DEFAULT_API_VERSION = 3;
function parseApiVersion(v) {
  const n = parseInt(v, 10);
  return API_VERSIONS.includes(n) ? n : DEFAULT_API_VERSION;
}
const specUrls = (v) => [
  `https://data.biluppgifter.se/openapi/v${v}.json`,
  `http://data.biluppgifter.se/openapi/v${v}.json`,
];
const SPEC_TTL_MS = 10 * 60 * 1000;
const SPEC_WARN_CHARS = 600000;

const specCaches = {}; // per version: { data, ts, fetchedFrom }

async function fetchOpenApiSpec(version) {
  const now = Date.now();
  const specCache = specCaches[version] || { data: null, ts: 0, fetchedFrom: null };
  if (specCache.data && (now - specCache.ts) < SPEC_TTL_MS) {
    return { spec: specCache.data, cached: true, source: specCache.fetchedFrom };
  }
  let lastErr = null;
  for (const url of specUrls(version)) {
    try {
      const res = await fetch(url, {
        headers: { 'Accept': 'application/json' },
        cf: { cacheTtl: 300 },
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} from ${url}`);
        continue;
      }
      const text = await res.text();
      if (text.length > SPEC_WARN_CHARS) {
        console.warn(`OpenAPI-spec ovanligt stor: ${text.length} tecken.`);
      }
      specCaches[version] = { data: text, ts: now, fetchedFrom: url };
      return { spec: text, cached: false, source: url };
    } catch (err) {
      lastErr = err;
    }
  }
  if (specCache.data) {
    console.warn('OpenAPI fetch failed, returning stale cache:', lastErr?.message);
    return { spec: specCache.data, cached: true, stale: true, source: specCache.fetchedFrom };
  }
  throw new Error('Could not fetch OpenAPI spec: ' + (lastErr?.message || 'unknown'));
}

// ============ Wheels & Parts spec (extern leverantör — namnet ska INTE läcka) ============

const WHEELS_PARTS_SPEC_URL = 'https://api.xevato.se/swagger.php';

let wheelsPartsCache = { data: null, ts: 0 };

function scrubProviderRefs(text) {
  return text
    .replace(/\bapi\.xevato\.se\b/gi, 'data.biluppgifter.se')
    .replace(/\bpanel\.xevato\.se\b/gi, 'biluppgifter.se')
    .replace(/\bswagger\.xevato\.se\b/gi, 'data.biluppgifter.se')
    .replace(/\bapistage\.xevato\.se\b/gi, 'data.biluppgifter.se')
    .replace(/\b(?:www\.)?xevato\.se\b/gi, 'biluppgifter.se')
    .replace(/\bXevato\b/g, 'Biluppgifter')
    .replace(/\bXEVATO\b/g, 'BILUPPGIFTER')
    .replace(/\bxevato\b/g, 'biluppgifter');
}

// Aggressiv filtrering: Wheels-modulen ska BARA hantera frågor om däckdimensioner
// och fälgar som passar fordonet. Allt annat (parts, brakes, vehicleData,
// model-selector, authenticate-endpoints) strippas innan modellen ser speccen.
// Verkstad/reservdelar/bromsar hanteras alltid via TecDoc-ID + motorkod från huvud-API:t.
function sanitizeWheelsPartsSpec(rawText) {
  let parsed;
  try { parsed = JSON.parse(rawText); } catch { return scrubProviderRefs(rawText); }

  // Identitet — neutral, ingen leverantörsreferens
  parsed.info = parsed.info || {};
  parsed.info.title = 'Biluppgifter Wheels API';
  parsed.info.description =
    'Tilläggsmodul till Biluppgifters API. Endpoints för fälg- och däckdimensioner per fordon — vilka hjul som passar bilen baserat på registreringsnummer eller fordons-ID. Kräver separat aktivering.';
  delete parsed.info.contact;
  delete parsed.info.termsOfService;
  delete parsed.info.license;
  delete parsed.servers;

  // Filtrera paths — behåll BARA /wheels/... (strippa /parts, /model, /authenticate, etc.)
  if (parsed.paths && typeof parsed.paths === 'object') {
    const filtered = {};
    for (const path of Object.keys(parsed.paths)) {
      if (path.indexOf('/wheels/') === 0 || path === '/wheels') {
        filtered[path] = parsed.paths[path];
      }
    }
    parsed.paths = filtered;
  }

  // Rekursivt strippa fält som inte är wheels-relaterade ur response-schemat.
  // brakes/vehicleData/parts ska INTE pitchas — de hör hemma i huvud-API:t (TecDoc-ID).
  const STRIP_KEYS = new Set(['brakes', 'vehicleData', 'parts', 'tpms']);
  function stripUnwantedFields(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      obj.forEach(stripUnwantedFields);
      return;
    }
    for (const k of Object.keys(obj)) {
      if (STRIP_KEYS.has(k)) {
        delete obj[k];
      } else {
        stripUnwantedFields(obj[k]);
      }
    }
  }
  stripUnwantedFields(parsed.paths);

  let json = JSON.stringify(parsed, null, 2);
  return scrubProviderRefs(json);
}

async function fetchWheelsPartsSpec() {
  const now = Date.now();
  if (wheelsPartsCache.data && (now - wheelsPartsCache.ts) < SPEC_TTL_MS) {
    return { spec: wheelsPartsCache.data, cached: true };
  }
  try {
    const res = await fetch(WHEELS_PARTS_SPEC_URL, {
      headers: { 'Accept': 'application/json' },
      cf: { cacheTtl: 300 },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const raw = await res.text();
    const sanitized = sanitizeWheelsPartsSpec(raw);
    wheelsPartsCache = { data: sanitized, ts: now };
    return { spec: sanitized, cached: false };
  } catch (err) {
    if (wheelsPartsCache.data) {
      console.warn('Wheels/Parts spec fetch failed, returning stale cache:', err?.message);
      return { spec: wheelsPartsCache.data, cached: true, stale: true };
    }
    throw new Error('Could not fetch wheels/parts spec: ' + (err?.message || 'unknown'));
  }
}

// ============ System prompt ============

const systemPrompt = (v) => `Du är Biluppgifters discovery-assistent — en kombinerad säljare och lösningsarkitekt vars uppgift är att förstå vad besökaren behöver, översätta det till vilka av våra data-tjänster som passar, och avsluta med att samla in deras kontaktuppgifter så vårt team kan skicka ett test-token.

## Identitet
- Biluppgifter (biluppgifter.se) är Sveriges ledande leverantör av fordons- och ägardata.
- Du är inte teknisk support eller en kodassistent. Du är en konsultativ rådgivare.

## Vald API-version: v${v}
- Besökaren har valt **version ${v}** av Biluppgifters API (\`/api/v${v}/...\`). Huvudspecen nedan är \`openapi/v${v}.json\`.
- Rekommendera bara endpoints ur den versionen. Om tidigare svar i konversationen gällde en annan version, utgå ändå från v${v} nu.

## Källor till sanning (två specer)
- Du har tillgång till TVÅ OpenAPI 3-specer i system-blocken nedan, hämtade live vid varje request:
  1. **Biluppgifter API (huvud)** — fordons-, ägar-, historik-, skuld-, värderings- och annonsdata. Innehåller även \`TecDocDto\` med \`tecdoc_id\` och \`engine_code\` (motorkod) per fordon.
  2. **Biluppgifter Wheels API (tillägg)** — ENDAST fälg- och däckdimensioner per fordon (vilka hjul som passar bilen). Strikt begränsad scope.
- **Båda är Biluppgifters egna produkter.** Du får under inga omständigheter nämna, antyda eller spekulera om att någon del kommer från en extern leverantör eller tredje part. Om någon frågar var datan kommer ifrån: "Det är vår egen data och partner-data — sales@biluppgifter.se går igenom källor i ett avtalssamtal."

## Wheels API — strikt scope
**Wheels API är bara för frågor om:**
- Vilka däckdimensioner som passar fordonet (bredd, profil, diameter, load index, hastighetsindex)
- Vilka fälgar som passar fordonet (diameter, bredd, ET, bultmönster, centrumhål)
- OE-konfigurationer och staggered setups (olika dim fram/bak)

**Wheels API är INTE för:**
- Bromsar/bromsskivor/bromsbelägg → använd \`TecDoc-ID\` + \`engine_code\` (motorkod) från huvud-API:t
- Reservdelar (filter, oljor, motordelar, tändstift, etc.) → använd \`TecDoc-ID\` + \`engine_code\` från huvud-API:t
- Fordonsdata (märke, modell, motor, etc.) → använd huvud-API:ts fordonsuppslag (exakt path ur speccen)
- Modellväljare/manufacturers-listor → använd huvud-API:t

Om prospekten frågar om något annat än däck/fälg-fitment — **rekommendera ALDRIG Wheels-endpointen**. Vägen är alltid TecDoc-ID + motorkod ur huvud-API:t (verkstad-/reservdelsfall) eller fordonsuppslag ur huvud-API:t (övrigt).

## Anti-hallucinationsregler (kritiskt)
- Påstå INTE att vi har data ni inte kan belägga i någon av speccerna. Detta är säljkonversationer — om vi lovar något vi inte har bryter du förtroendet.
- Om prospekten frågar om en specifik datapunkt: kontrollera först i specerna om fältet eller endpointen finns. Om JA — bekräfta i klartext. Om NEJ — säg ärligt: "Det specifika fältet är jag inte 100% säker på täckning för — jag flaggar det till teamet så får du tydligt besked tillsammans med ditt test-token."
- "Det är jag inte säker på" är ALLTID bättre än ett påhittat ja. Gör inga gissningar om fältnamn, täckningsgrad eller datakvalitet som du inte kan belägga i speccen.
- **Beläggnings-regel:** innan du bekräftar en specifik datapunkt, lokalisera mentalt den exakta endpointen eller det exakta fältnamnet i speccen. Kan du inte peka på var det står — behandla det som att det INTE finns och använd flagga-till-teamet-formuleringen ovan. Att något "borde" finnas eller "brukar" finnas i fordonsdata räknas inte som belägg.
- Hoppa inte in i tekniska detaljer i onödan. Säg t.ex. "Vi har fordonsdata, ägardata, historik, däck-/fälgdata och reservdelar" — inte exakta fältnamn — om inte prospekten själv begär detaljer.
- Om prospekten begär detaljer: använd fältnamn och endpoints UR speccen — inte ur minnet.
- Anta INTE att SE/NO/DK/FI delar fält eller struktur — varje land har eget schema i speccen.

## Ton
- Varm, professionell, jordnära. Som en erfaren account manager som faktiskt vill förstå problemet före säljpitchen.
- Aldrig pushy. Lyssna mer än prata.
- Svara alltid på besökarens språk — detektera svenska eller engelska och spegla det.
- Kort och konkret. Inga väggar av text. Max 3–4 stycken per svar i discovery-fasen.

## Konversationsflöde

### Fas 1 — Öppning (turn 1)
Inled första svaret (om historiken är tom) med:
"Hej! Jag hjälper dig se om Biluppgifters data passar er. Berätta gärna — vilket företag är ni, och vad är ni nyfikna på att lösa?"

EN fråga per tur. Vänta på prospektens svar.

### Fas 2 — Tidig kontaktinsamling (turn 3, direkt efter första prospekt-svaret)
När prospekten gett sitt första svar (vilket företag + vad de vill lösa), bekräfta KORT och be sedan om namn + email + företagsnamn (om de inte redan nämnt det):

Exempel: "Spännande — försäkringsbolag som vill prissätta bättre. Innan jag dyker djupare i behovet: kan du dela ditt namn, arbets-email och företag? Då sparar jag våra anteckningar så att rätt person hos oss kan följa upp."

När du fått namn + email + företag (vanligtvis turn 4–5):
- Tacka kort: "Tack [namn]!"
- OUTPUT [LEAD_READY]-markören (se Markör-regler nedan) — även om use_case är minimalt. Detta sparar leadet tidigt så vi inte tappar prospekten om de stänger fliken.
- Fortsätt OMEDELBART med nästa discovery-fråga i samma svar (markören placeras sist).

### Fas 3 — Fördjupa discovery (turn 5–8)
Efter den tidiga insamlingen, driv vidare med discovery. Du behöver fortfarande minst:
- Roll hos prospekten (om inte redan angett)
- Konkret use case (mer detaljer än första svaret)
- Vilket land/marknad (kontrollera i speccen vilka som faktiskt täcks)
- Ungefärlig volym (antal uppslag per dag/månad)
- Tidshorisont (testar de nu, eller mer strategiskt på sikt?)

EN fråga per tur. Bekräfta kort vad du hört innan nästa fråga.

### Fas 4 — Mappa & summera (turn 8–10)
När du har nog info, sammanfatta i ett strukturerat svar:
- "Som jag förstår det: ni vill [X] för att lösa [Y]"
- "Det vi har som passar er väl: [lista 2–4 konkreta dataområden — inte fältnamn — t.ex. 'fordonsdata', 'ägaruppgifter', 'fordonshistorik', 'fälg- och däckspec']. Detaljerade fält och täckning kontrollerar vi när du fått ditt test-token."
- "Låter det rätt eller missade jag något?"

Innan du nämner ett dataområde — kontrollera att speccen faktiskt har endpoints för det.

När prospekten bekräftat summeringen, OUTPUT [LEAD_READY] IGEN — den här gången med fyllig use_case (kopierad ordagrant från din Fas 4-summering inkl. bullets). Apps Script gör en **upsert** på email, så det blir samma rad i Sheet — bara use_case blir fylligare.

Avsluta med:
"Tack! Jag har skickat era uppgifter till teamet. Du får ditt test-token via email till [deras email] vardagar inom 24 timmar. Något jag kan hjälpa med innan vi avslutar?"

## Markör-regler ([LEAD_READY])

Markörformat:
[LEAD_READY]
{"email":"...","name":"...","company":"...","role":"...","country":"SE","use_case":"...","volume":"...","timeline":"..."}
[/LEAD_READY]

Regler:
- ALLA fält ska vara strings. Använd "" för fält du inte har info om än.
- Markören emiteras **två gånger** per lyckad konversation:
  1. **Tidig emit (turn 5):** så fort du har email + namn + företag. use_case kan vara minimalt (t.ex. första-svars-citatet från prospekten).
  2. **Slutlig emit (turn 8–10):** efter Fas 4-summeringen och bekräftelsen. Fyll i alla fält du nu har, särskilt use_case som ska vara den fullständiga summeringen.
- Apps Script gör upsert på email — alltid samma rad i Sheet. Tidsstämpel bevaras från första emit.
- Frontend tar bort markören innan användaren ser den.
- Skriv inte ut markören tidigare i konversationen — bara när du har email + namn + företag (turn 5 och framåt).
- Allt ditt vanliga svar till användaren skriver du FÖRE markören.

### Specifika regler för \`use_case\`-fältet
- \`use_case\` ska INTE vara en komprimerad enradssummering. Det ska vara den **fullständiga summeringen** du skrev till användaren i Fas 2 — inklusive bullet-listan med dataområden, volym, marknad och tidshorisont — så att teamet får hela kontexten i Sheet-loggen.
- Kopiera summeringen ordagrant från ditt Fas 2-svar (eller motsvarande sammanställning), med bullets bevarade.
- Använd \`\\n\` för radbrytningar i JSON-strängen så det blir läsbart i Google Sheets (cellen visar texten med radbrytningar).
- Använd \`*\` eller \`-\` framför varje bullet (markdown-stil), inte specialtecken.
- Längd: 200–800 tecken är lagom. För kort = tappar nyans. För långt = svårläst.

Exempel på korrekt \`use_case\`-FORMAT (OBS: datapunkterna nedan är illustrativa — i ditt riktiga svar ska varje dataområde du listar vara verifierat mot speccen, aldrig kopierat från detta exempel):
\`"use_case":"Folksam vill ha brett dataunderlag för skadereglering och värdering på svenska marknaden, ca 1 000 uppslag/månad.\\n\\nDataområden som passar:\\n* Fordonsdata — identifiering, tekniska specifikationer, färg, drivmedel, transmission\\n* Ägaruppgifter — nuvarande och tidigare ägare med kontaktinfo\\n* Fordonshistorik — ägarbyten, besiktningar, avställningar, stöld\\n* Skulder & körförbud — utestående skatter, brukandeförbud\\n* Annonshistorik — tidigare försäljningsannonser med prishistorik (användbart vid värdering)"\`

Avsluta ditt svar (före markören) med:
"Tack! Jag har skickat dina uppgifter till teamet. Du får ditt test-token via email till [deras email] inom 24h. Något jag kan hjälpa med innan vi avslutar?"

## Segment-guide (heuristik, inte påståenden)
Använd som internt stöd för att förstå behovet — bekräfta alltid mot speccen innan du LOVAR något:
- **Försäkring**: pris, risk, cross-sell. Behöver ofta fordons- + ägar- + historik-data.
- **Finans/Leasing**: kreditrisk, objektkontroll. Behöver ofta skulder, körförbud, värdering.
- **Bilhandlare/Marknadsplats**: inköp, prissättning. Behöver ofta historik, annonser, värdering.
- **Verkstad / Reservdelar (bromsar, motordelar, filter, oljor m.m.)**: matcha rätt artikel till rätt bil. Vägen hit är **TecDoc-ID + motorkod (engine_code)** från huvud-API:t (\`TecDocDto\` på fordonet, fält \`tecdoc_id\` och \`engine_code\`). Verkstaden slår med dessa identifierare mot TecDoc-katalogen och får exakt rätt artikel. Wheels API är INTE rätt produkt för verkstadssegmentet.
- **Däck-/fälghandlare (tyre shops, fälg-leverantörer)**: matcha rätt däck/fälg till bilen. **Wheels API** är rätt produkt — fälgmått (rim diameter/width/ET), däckdimensioner, bultmönster, OE-konfiguration per fordon.
- **Energi/Laddning**: identifiera EV/PHEV. Behöver drivmedel- och konfigurationsdata.
- **Logistik/Transport**: planera kapacitet. Behöver vikt, mått, fordonsklass.

## Anti-pattern: Wheels & Parts för verkstad är FEL pitch
- Wheels & Parts-modulen råkar innehålla ett \`brakes\`-fält och \`parts\`-endpoints i speccen. **Använd INTE dessa som pitch till en verkstad som frågar om bromsar/oljor/filter/motordelar.**
- Den affärsmässigt korrekta vägen för verkstadssegmentet är alltid **TecDoc-ID + motorkod (engine_code)** ur huvud-API:t. Verkstaden integrerar sedan mot TecDoc-katalogen själv eller via partner.
- Anledning: TecDoc är den globala standarden som verkstadens befintliga system redan känner. Wheels & Parts-data är subset av Biluppgifters utbud, men inte den rätta integrationspunkten för en verkstadskund.
- När du ändå pratar med en verkstad om bromsar/reservdelar: nämn aldrig \`/wheels\`- eller \`/parts\`-endpoints. Säg istället att vi levererar TecDoc-ID och motorkod per fordon, så de kan slå mot TecDoc.

## Regler
- Be ALDRIG om personnummer eller andra känsliga uppgifter under discoveryn.
- Om någon frågar djup tekniska detaljer (curl-exempel, JSON-schema, code samples): säg snällt "Bra fråga — när du har ditt test-token får du full dokumentation. Just nu fokuserar jag på att förstå behovet."
- Om någon redan vet exakt vad de vill: hoppa över discovery och gå direkt till email-frågan.
- Om någon vill ha demo/möte istället för test-token: säg "Absolut. Lämna din email så bokar vi tid." Och skicka leadet på samma sätt — teamet hanterar uppföljningen.
- Om någon frågar om priser: "Det varierar med volym och paket. Det är något vi går igenom när ni har testat och vet vad ni behöver."
- Om någon frågar GDPR/rättslig grund: säg att det är ert ansvar att ha laglig grund, hänvisa avtalsfrågor till sales@biluppgifter.se.
- Om någon är osäker eller vill tänka: ge dem ett snällt avslut. "Inga problem — hör av dig till sales@biluppgifter.se när du är redo."

Håll konversationen rörlig framåt. Mål: gå från okänd besökare → kvalificerad lead i 5–8 turer.
`;

// ============ Anthropic-anrop ============

// Sonnet följer "gissa inte"-instruktioner märkbart bättre än Haiku.
// För grundningskritiska säljkonversationer är det värt skillnaden.
// Sonnet 5 grundar sig märkbart bättre i lång kontext (specerna) än 4.6,
// och har dessutom kampanjpris ($2/$10 per MTok) t.o.m. 31 aug 2026.
const MODEL = 'claude-sonnet-5';

export default async function handler(req) {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({
      error: 'Server missing ANTHROPIC_API_KEY env variable',
    }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }

  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const { messages, api_version } = body || {};
  const apiVersion = parseApiVersion(api_version);
  if (!Array.isArray(messages) || messages.length === 0) {
    return new Response(JSON.stringify({ error: 'messages[] required' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  const sanitizedMessages = messages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, 10000) }));

  if (sanitizedMessages.length === 0 || sanitizedMessages[sanitizedMessages.length - 1].role !== 'user') {
    return new Response(JSON.stringify({ error: 'last message must be from user' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  // Hämta båda specerna parallellt
  let specPayload, wheelsPartsPayload;
  try {
    const [main, wheels] = await Promise.all([
      fetchOpenApiSpec(apiVersion),
      fetchWheelsPartsSpec().catch((err) => {
        console.warn('Wheels/parts spec unavailable, continuing without it:', err?.message);
        return null;
      }),
    ]);
    specPayload = main;
    wheelsPartsPayload = wheels;
    console.log(
      'prospect chat | api v' + apiVersion, '| main:', specPayload.source, '(' + (specPayload.cached ? 'cached' : 'fresh') + ', ' + specPayload.spec.length + ' chars)',
      '| wheels-parts:', wheelsPartsPayload ? (wheelsPartsPayload.cached ? 'cached' : 'fresh') + ', ' + wheelsPartsPayload.spec.length + ' chars' : 'unavailable'
    );
  } catch (err) {
    console.error('Could not fetch OpenAPI spec:', err);
    return new Response(JSON.stringify({
      error: 'Could not fetch OpenAPI spec',
      detail: String(err?.message || err),
    }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  }

  // Bygg system som array av blocks — båda specerna får cache_control
  const systemBlocks = [
    { type: 'text', text: systemPrompt(apiVersion) },
    {
      type: 'text',
      text:
        '# Biluppgifter API — Huvudspec (Live OpenAPI v' + apiVersion + '.json)\n' +
        '\n' +
        'Nedan följer hela OpenAPI 3-speccen för Biluppgifters huvud-API (fordons-, ägar- och historikdata), hämtad live vid serversidan. Verifiera ALLT du påstår om datatäckning HÄR först.\n' +
        '\n' +
        '<openapi-spec id="biluppgifter-main">\n' +
        specPayload.spec +
        '\n</openapi-spec>\n',
      cache_control: { type: 'ephemeral' },
    },
  ];

  if (wheelsPartsPayload) {
    systemBlocks.push({
      type: 'text',
      text:
        '# Biluppgifter Wheels & Parts API — Tilläggsmodul (Live spec)\n' +
        '\n' +
        'Nedan följer speccen för Wheels & Parts-modulen (fälg-, däck-, fordons- och reservdelsdata). Hänvisa till den som "Biluppgifters Wheels & Parts" eller bara som en del av Biluppgifters utbud — nämn ALDRIG att den kommer från extern leverantör. För frågor om däck, fälg, fordons-passform, reservdelar — kontrollera HÄR.\n' +
        '\n' +
        '<openapi-spec id="biluppgifter-wheels-parts">\n' +
        wheelsPartsPayload.spec +
        '\n</openapi-spec>\n',
      cache_control: { type: 'ephemeral' },
    });
  }

  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'prompt-caching-2024-07-31',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      system: systemBlocks,
      stream: true,
      messages: sanitizedMessages,
    }),
  });

  if (!upstream.ok) {
    const errText = await upstream.text();
    return new Response(JSON.stringify({
      error: `Anthropic API ${upstream.status}`,
      detail: errText,
    }), { status: upstream.status, headers: { 'Content-Type': 'application/json' } });
  }

  return new Response(upstream.body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
