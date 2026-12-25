import { z } from 'zod';

export const recordingSchema = z
  .object({
    source: z.enum(['desktop', 'editor', 'microphone', 'system']).default('desktop'),
    fps: z.union([z.literal(30), z.literal(60)]).default(30),
    seconds: z.number().int().min(1).max(21600).default(3600),
    audio: z.boolean().default(false),
  })
  .strict();

export type RecordingOptions = z.infer<typeof recordingSchema>;
export type RecordingState = {
  unavailable?: string;
  editor: boolean;
  audioInput?: string;
  microphoneInput?: string;
  audioUnavailable?: string;
  microphoneUnavailable?: string;
  status: 'idle' | 'confirming' | 'starting' | 'recording' | 'saving' | 'saved' | 'failed';
  id?: string;
  options?: RecordingOptions;
  startedAt?: number;
  mediaId?: string;
  file?: string;
  error?: string;
};

export function recordingActive(state?: RecordingState) {
  return !!state && ['confirming', 'starting', 'recording', 'saving'].includes(state.status);
}

export function audioOnly(source: string) {
  return source === 'microphone' || source === 'system';
}
