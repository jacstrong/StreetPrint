import { useRef, useState } from 'react';
import { NominatimGeocoder, type Place } from '@street-print/sources';

/**
 * Search on submit, never as you type.
 *
 * Nominatim's usage policy rules out autocomplete outright -- a request per
 * keystroke is exactly the traffic it asks clients not to generate. Photon is
 * built for type-ahead if that is wanted later.
 */
const geocoder = new NominatimGeocoder();

interface Props {
  onPick: (place: Place) => void;
}

export function PlaceSearch({ onPick }: Props) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Place[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const found = await geocoder.search(query);
      setResults(found);
      if (found.length === 0) setError('Nothing found. Try adding a state or country.');
    } catch (err) {
      setError((err as Error).message);
      setResults(null);
    } finally {
      setBusy(false);
    }
  };

  const choose = (place: Place) => {
    onPick(place);
    setResults(null);
    setQuery(place.short);
  };

  return (
    <div className="search" ref={boxRef}>
      <form onSubmit={submit}>
        <input
          type="search"
          value={query}
          placeholder="Find a place, e.g. Price, Utah"
          onChange={(e) => { setQuery(e.target.value); setResults(null); setError(null); }}
        />
        <button type="submit" disabled={busy || !query.trim()}>{busy ? '...' : 'Find'}</button>
      </form>

      {(results?.length ?? 0) > 0 && (
        <ul className="results">
          {results!.map((place) => (
            <li key={`${place.lat},${place.lon},${place.name}`}>
              <button type="button" onClick={() => choose(place)}>
                <strong>{place.short}</strong>
                <span>{place.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="search-error">{error}</p>}
    </div>
  );
}
