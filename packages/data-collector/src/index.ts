import {
  entryKey,
  listArchivedMonths,
  mergeEntries,
  readIndex,
  readMonth,
  summarize,
  writeIndex,
  writeMonth,
} from './archive.js';
import { loadDotEnv, requireEnv } from './env.js';
import { fetchChanges, type ChangeType, type RawChange, type RawShow } from './streamingAvailability.js';
import { PROVIDERS, type Entry, type Localized, type Provider, type ShowType } from './types.js';

/** Die API liefert höchstens 31 Tage rückwärts bzw. vorwärts. */
const WINDOW_DAYS = 31;
/**
 * Abstand zum harten 31-Tage-Limit. Die API prüft es beim Eintreffen des
 * Requests, nicht beim Berechnen des Fensters – ohne Puffer scheitert schon
 * der zweite Aufruf eines Laufs mit "cannot be more than 31 days in the past".
 */
const WINDOW_SAFETY_MS = 10 * 60 * 1000;
/** Kulanz, weil Anbieter Zugänge gelegentlich mit Verzögerung melden. */
const GRACE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Schmaleres Vorschaufenster für Ankündigungen. Anders als bei "new" lässt
 * sich dieser Abruf nicht inkrementell eingrenzen: die API filtert nach
 * Verfügbarkeitsdatum, nicht nach Ankündigungsdatum – eine heute neu
 * angekündigte Serie für Tag 20 taucht erst auf, wenn genau dieser Tag
 * erneut abgefragt wird. Jeder Lauf muss also das komplette Fenster erneut
 * holen; ein schmaleres Fenster hält die Seitenzahl trotzdem klein, weil
 * kaum ein Anbieter mehr als zwei Wochen im Voraus ankündigt.
 */
const UPCOMING_WINDOW_DAYS = 14;
/**
 * Ankündigungen ändern sich selten von einem Tag auf den anderen. Ein
 * täglicher voller Durchlauf über das Vorschaufenster hat zuletzt allein
 * dafür das Monatskontingent von 1.000 Requests gesprengt (siehe Kommentar
 * in fetchChanges: ~565 relevante Änderungen je 31-Tage-Fenster, pro
 * Sprache ein Request je 25 Treffer – zweisprachig täglich wiederholt kommt
 * das schnell auf mehrere hundert Requests im Monat allein für die Vorschau).
 * Alle paar Tage reicht für eine Vorschau völlig aus.
 *
 * Der Cron-Job läuft nur noch alle 3 Tage, deshalb holt jeder geplante Lauf
 * die Vorschau mit. Bewusst unter 3 Tagen: GitHub startet geplante Läufe oft
 * Stunden verspätet, mit genau 3 Tagen fiele sonst jeder zweite Abruf aus.
 * Nur zusätzliche manuelle Läufe dazwischen überspringen die Vorschau.
 */
const UPCOMING_INTERVAL_DAYS = 2;

/**
 * Einmalige Nachprüfung: holt das volle 31-Tage-Fenster samt Vorschau und
 * entfernt archivierte Einträge, die der Sprachfilter jetzt verwirft.
 * Kostet deutlich mehr Requests als ein normaler Lauf.
 */
const RECHECK = process.env.RECHECK === 'true';

/**
 * Nur echte Abo-Inhalte – Kauf, Leihe und Zusatzkanäle sind kein Katalog-Zugang.
 * Die API filtert das über die `.subscription`-Kataloge bereits mit; dieser
 * Check bleibt als Absicherung, falls die Abfrage je erweitert wird.
 */
const RELEVANT_OPTION_TYPES = new Set(['subscription']);

/** ISO-639-2-Codes für Deutsch (bibliographisch und terminologisch) plus ISO 639-1. */
const GERMAN_LANGUAGE_CODES = new Set(['deu', 'ger', 'de']);

type GermanAvailability = 'german' | 'foreign' | 'unknown';

/**
 * Prüft, ob ein Titel beim Anbieter mit deutschem Ton läuft. Prime Video DE
 * führt viele OV-Uploads, meist nur mit deutschen Untertiteln, die sonst die
 * Liste dominieren. Fehlen Tonangaben, bleibt der Titel drin.
 */
function germanAvailability(show: RawShow | undefined, provider: string | undefined): GermanAvailability {
  const options = (show?.streamingOptions?.de ?? []).filter(
    (option) => option.service?.id === provider && RELEVANT_OPTION_TYPES.has(option.type ?? ''),
  );
  const languages = options.flatMap((option) => (option.audios ?? []).map((audio) => audio.language));
  if (languages.length === 0) return 'unknown';
  return languages.some((language) => GERMAN_LANGUAGE_CODES.has(language?.toLowerCase() ?? ''))
    ? 'german'
    : 'foreign';
}

const BERLIN_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Unix-Sekunden → `YYYY-MM-DD` in deutscher Zeitzone. */
function toBerlinDate(unixSeconds: number): string {
  return BERLIN_DATE.format(new Date(unixSeconds * 1000));
}

function isProvider(value: string | undefined): value is Provider {
  return PROVIDERS.includes(value as Provider);
}

function toShowType(value: string | undefined): ShowType {
  return value === 'series' ? 'series' : 'movie';
}

/**
 * Führt die Genres beider Sprachdurchläufe zusammen. Über die Position geht
 * das nicht: die API sortiert Genres je Sprache alphabetisch, „Comedy,
 * Fantasy" wird im Deutschen zu „Fantasy, Komödie". Maßgeblich ist die ID.
 */
function mergeGenres(de: RawShow | undefined, en: RawShow | undefined): Localized[] {
  const englishById = new Map(
    (en?.genres ?? [])
      .filter((genre) => genre.id !== undefined && genre.name)
      .map((genre) => [String(genre.id), genre.name!]),
  );

  const source = de?.genres?.length ? de.genres : (en?.genres ?? []);
  return source
    .filter((genre) => Boolean(genre.name))
    .map((genre) => {
      const english = genre.id === undefined ? undefined : englishById.get(String(genre.id));
      return { de: genre.name!, en: english ?? genre.name! };
    });
}

function toEntry(
  change: RawChange,
  show: RawShow | undefined,
  english: RawShow | undefined,
  upcoming: boolean,
): Entry | null {
  const provider = change.service?.id;
  if (!isProvider(provider)) return null;
  if (change.itemType !== 'show') return null;
  if (!RELEVANT_OPTION_TYPES.has(change.streamingOptionType ?? '')) return null;
  // Ohne Zeitstempel lässt sich der Eintrag keinem Monat zuordnen.
  if (typeof change.timestamp !== 'number') return null;

  const title = show?.title ?? show?.originalTitle ?? '';
  if (!title) return null;

  const overview = show?.overview ?? '';

  return {
    showId: change.showId,
    imdbId: show?.imdbId ?? null,
    provider,
    showType: toShowType(change.showType ?? show?.showType),
    addedAt: toBerlinDate(change.timestamp),
    upcoming,
    link: change.link ?? null,
    title: { de: title, en: english?.title ?? english?.originalTitle ?? title },
    overview: { de: overview, en: english?.overview || overview },
    releaseYear: show?.releaseYear ?? show?.firstAirYear ?? null,
    genres: mergeGenres(show, english),
    // Unbewertete Titel kommen mit 0 statt null – sonst stünde überall "0.0".
    rating: typeof show?.rating === 'number' && show.rating > 0 ? show.rating : null,
  };
}

interface CollectResult {
  entries: Entry[];
  truncated: boolean;
  /** Neuester Zeitstempel unter den geholten Änderungen, in Unix-Sekunden. */
  latestTimestamp: number | null;
  /** Schlüssel verworfener Titel, damit sie auch aus dem Archiv verschwinden. */
  rejected: Set<string>;
}

/**
 * Holt einen Änderungstyp in beiden Sprachen und baut daraus die Einträge.
 * Der englische Durchlauf dient nur als Übersetzungsquelle; schlägt er fehl,
 * bleiben die deutschen Texte stehen statt den ganzen Lauf abzubrechen.
 */
async function collect(
  apiKey: string,
  changeType: ChangeType,
  from: number,
  to: number,
): Promise<CollectResult> {
  const german = await fetchChanges({ apiKey, changeType, from, to, outputLanguage: 'de' });

  let english = new Map<string, RawShow>();
  try {
    english = (await fetchChanges({ apiKey, changeType, from, to, outputLanguage: 'en' })).shows;
  } catch (error) {
    console.warn(
      `[${changeType}/en] Englische Texte nicht verfügbar, verwende die deutschen:`,
      error instanceof Error ? error.message : error,
    );
  }

  const entries: Entry[] = [];
  const rejected = new Set<string>();
  let foreign = 0;
  let unknown = 0;
  for (const change of german.changes) {
    const show = german.shows.get(change.showId);
    const entry = toEntry(change, show, english.get(change.showId), changeType === 'upcoming');
    if (!entry) continue;
    const availability = germanAvailability(show, entry.provider);
    if (availability === 'foreign') {
      rejected.add(entryKey(entry));
      foreign += 1;
      continue;
    }
    if (availability === 'unknown') unknown += 1;
    entries.push(entry);
  }

  const timestamps = german.changes
    .map((change) => change.timestamp)
    .filter((value): value is number => typeof value === 'number');

  console.log(
    `[${changeType}] ${german.changes.length} Änderungen, davon ${entries.length} relevant ` +
      `(${foreign} ohne deutschen Ton verworfen, ${unknown} ohne Tonangaben behalten)`,
  );

  return {
    entries,
    truncated: german.truncated,
    latestTimestamp: timestamps.length ? Math.max(...timestamps) : null,
    rejected,
  };
}

async function main(): Promise<void> {
  loadDotEnv();
  const apiKey = requireEnv('STREAMING_API_KEY');

  const now = Date.now();
  const previousIndex = await readIndex();
  const lastCollected = previousIndex?.lastCollectedAt
    ? new Date(previousIndex.lastCollectedAt).getTime()
    : Number.NaN;

  const earliest = now - WINDOW_DAYS * DAY_MS + WINDOW_SAFETY_MS;
  const desiredFrom =
    RECHECK || Number.isNaN(lastCollected) ? earliest : lastCollected - GRACE_DAYS * DAY_MS;
  const from = Math.floor(Math.max(desiredFrom, earliest) / 1000);
  const to = Math.floor(now / 1000);
  const upcomingTo = Math.floor((now + UPCOMING_WINDOW_DAYS * DAY_MS) / 1000);

  console.log(
    `Zeitfenster: ${new Date(from * 1000).toISOString()} bis ${new Date(to * 1000).toISOString()}`,
  );

  if (RECHECK) console.log('Nachprüfung: volles Zeitfenster, Vorschau wird erzwungen.');

  const fresh: Entry[] = [];
  const confirmed = await collect(apiKey, 'new', from, to);
  fresh.push(...confirmed.entries);
  const rejected = new Set(confirmed.rejected);

  const lastUpcomingCollected = previousIndex?.lastUpcomingCollectedAt
    ? new Date(previousIndex.lastUpcomingCollectedAt).getTime()
    : Number.NaN;
  const dueForUpcoming =
    RECHECK ||
    Number.isNaN(lastUpcomingCollected) ||
    now - lastUpcomingCollected >= UPCOMING_INTERVAL_DAYS * DAY_MS;

  // Zuletzt erfolgreich geholter Stand bleibt stehen, wenn dieser Lauf
  // übersprungen wird oder der Abruf fehlschlägt – sonst würde ein Fehler
  // fälschlich als "gerade erst geholt" durchgehen und den nächsten
  // fälligen Abruf verschieben.
  let lastUpcomingCollectedAt = previousIndex?.lastUpcomingCollectedAt ?? null;
  if (dueForUpcoming) {
    try {
      const announced = await collect(apiKey, 'upcoming', to, upcomingTo);
      fresh.push(...announced.entries);
      for (const key of announced.rejected) rejected.add(key);
      lastUpcomingCollectedAt = new Date(now).toISOString();
    } catch (error) {
      // Ankündigungen sind Beiwerk – der Lauf soll daran nicht scheitern.
      console.warn(
        '[upcoming] Abruf fehlgeschlagen, fahre nur mit bestätigten Zugängen fort:',
        error instanceof Error ? error.message : error,
      );
    }
  } else {
    console.log(
      `[upcoming] übersprungen – zuletzt ${lastUpcomingCollectedAt} geholt, ` +
        `nächster Abruf in frühestens ${UPCOMING_INTERVAL_DAYS} Tagen.`,
    );
  }

  const byMonth = new Map<string, Entry[]>();
  for (const entry of fresh) {
    const month = entry.addedAt.slice(0, 7);
    const list = byMonth.get(month) ?? [];
    list.push(entry);
    byMonth.set(month, list);
  }

  // Verworfene Titel können aus früheren Läufen schon im Archiv stehen,
  // deshalb werden dann alle Monate geprüft, nicht nur die berührten.
  const months = new Set(byMonth.keys());
  if (rejected.size) for (const month of await listArchivedMonths()) months.add(month);

  const generatedAt = new Date(now).toISOString();
  for (const month of [...months].sort()) {
    const previous = (await readMonth(month))?.entries ?? [];
    const kept = previous.filter((entry) => !rejected.has(entryKey(entry)));
    const removed = previous.length - kept.length;
    const incoming = byMonth.get(month) ?? [];
    if (incoming.length === 0 && removed === 0) continue;
    const merged = mergeEntries(kept, incoming);
    await writeMonth(month, merged, generatedAt);
    console.log(
      `[${month}] ${merged.length} Einträge (${merged.length - kept.length} neu, ${removed} entfernt)`,
    );
  }

  // Nur bis dahin fortschreiben, wo wir wirklich waren. Nach einem Abbruch am
  // Seitenlimit würde `now` die offenen Tage dauerhaft überspringen; mit dem
  // letzten tatsächlich geholten Zeitstempel arbeitet sich der nächste Lauf
  // weiter vor, bis das Archiv aufgeholt hat.
  const collectedThrough =
    confirmed.truncated && confirmed.latestTimestamp !== null
      ? new Date(confirmed.latestTimestamp * 1000).toISOString()
      : generatedAt;
  if (confirmed.truncated) {
    console.warn(`Unvollständiger Lauf – nächster Lauf setzt bei ${collectedThrough} an.`);
  }

  // Der Index listet alle Monate im Archiv, nicht nur die gerade berührten.
  const summaries = [];
  for (const month of await listArchivedMonths()) {
    const file = await readMonth(month);
    if (file) summaries.push(summarize(month, file.entries));
  }
  await writeIndex(summaries, generatedAt, collectedThrough, lastUpcomingCollectedAt ?? generatedAt);
  console.log(`Index geschrieben: ${summaries.length} Monate im Archiv`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
