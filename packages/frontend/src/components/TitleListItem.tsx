import { GenreIcon } from './GenreIcon';
import { ProviderMark } from './ProviderMark';
import { formatDay, type Labels } from '../i18n';
import { PROVIDER_LABELS, type Entry, type Language } from '../types';

/** Eine Zeile in der Listenansicht – kompaktes Gegenstück zur Titelkachel. */
export function TitleListItem({
  entry,
  language,
  labels,
  showOverview,
}: {
  entry: Entry;
  language: Language;
  labels: Labels;
  showOverview: boolean;
}) {
  const title = entry.title[language] || entry.title.de || entry.title.en;
  const overview = entry.overview[language] || entry.overview.de || entry.overview.en;
  const provider = PROVIDER_LABELS[entry.provider];
  const day = formatDay(entry.addedAt, language);
  const genres = entry.genres
    .filter((genre) => genre.en)
    .slice(0, 2)
    .map((genre) => ({ key: genre.en, label: genre[language] || genre.de || genre.en }));

  const body = (
    <>
      <span className="row-provider" title={provider}>
        <ProviderMark provider={entry.provider} />
      </span>

      <span className="row-main">
        <span className="row-title">{title}</span>
        <span className="row-meta">
          <span>{entry.showType === 'series' ? labels.seriesSingular : labels.movie}</span>
          {entry.releaseYear && <span>{entry.releaseYear}</span>}
          {genres.map((genre) => (
            <span key={genre.key} className="row-genre">
              <GenreIcon name={genre.key} />
              {genre.label}
            </span>
          ))}
          {entry.upcoming && <span className="row-flag">{labels.announced}</span>}
        </span>
        {showOverview && overview && <span className="row-overview">{overview}</span>}
      </span>

      {entry.rating !== null && entry.rating > 0 && (
        <span className="row-rating" title={labels.sortRating}>
          {(entry.rating / 10).toFixed(1)}
        </span>
      )}

      <span className="row-date">{entry.upcoming ? labels.comingOn(day) : labels.addedOn(day)}</span>
    </>
  );

  const className = `title-row provider-${entry.provider}`;
  if (!entry.link) return <div className={className}>{body}</div>;

  return (
    <a
      className={`${className} title-row-link`}
      href={entry.link}
      target="_blank"
      rel="noreferrer noopener"
      title={labels.watchOn(provider)}
    >
      {body}
    </a>
  );
}
