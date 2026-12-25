import { useState } from 'react';
import { encodeFont, decodeFont } from '../shared/fonts';
import type { Operation } from '../shared/model';
export default function FontImport({
  clipId,
  op,
}: {
  clipId?: string;
  op: (o: Operation) => void;
}) {
  const [error, setError] = useState('');
  return (
    <>
      <label className="import-button caption-import">
        Import font
        <input
          type="file"
          accept=".ttf,.otf,.woff,.woff2"
          aria-label="Import font"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            setError('');
            if (!file) return;
            try {
              if (file.size > 2_000_000) throw Error('Choose a font smaller than 2 MB.');
              const data = encodeFont(new Uint8Array(await file.arrayBuffer()));
              decodeFont(data);
              op({ type: 'addFont', data, ...(clipId ? { clipId } : {}) });
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Could not read this font.');
            }
          }}
        />
      </label>
      {error && (
        <p className="field-note" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
