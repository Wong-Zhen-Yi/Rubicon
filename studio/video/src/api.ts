import type { EditorState, Operation } from '../shared/model';
export async function request<T = EditorState>(
  url: string,
  body?: unknown,
  token?: string
): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
          body: JSON.stringify(body),
        }
  );
  const data = await response.json();
  if (!response.ok) throw Error(data.error ?? 'The action failed.');
  return data;
}
export const edit = (operation: Operation) => request('/api/operation', operation);
export const mediaUrl = (file?: string) => (file ? `/media/${encodeURIComponent(file)}` : '');
