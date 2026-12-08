import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeAudioChunkWindows,
  extensionForAudioMime,
  extractAccurateTranscript,
  mergeTranscribedText,
  normalizeTranscribeAudioMime,
  replaceLiveTranscriptSegment,
  sanitizeTranscribedText,
  stitchTranscriptChunks,
} from "./voice-transcription-utils";
import { parseVoiceAutoTranscribeValue } from "./voice-transcription-pref";

describe("Voice Transcription Helpers", () => {
  it("normalizes audio MIME types and maps safe file extensions", () => {
    assert.equal(normalizeTranscribeAudioMime("audio/webm;codecs=opus"), "audio/webm");
    assert.equal(normalizeTranscribeAudioMime("audio/x-wav"), "audio/wav");
    assert.equal(normalizeTranscribeAudioMime("audio/aac"), "audio/mp4");
    assert.equal(normalizeTranscribeAudioMime("audio/mp3"), "audio/mpeg");
    assert.equal(normalizeTranscribeAudioMime("application/javascript"), "audio/webm");

    assert.equal(extensionForAudioMime("audio/webm;codecs=opus"), "webm");
    assert.equal(extensionForAudioMime("audio/wav"), "wav");
    assert.equal(extensionForAudioMime("audio/mp4;codecs=mp4a.40.2"), "m4a");
    assert.equal(extensionForAudioMime("audio/ogg;codecs=opus"), "ogg");
    assert.equal(extensionForAudioMime("audio/mpeg"), "mp3");
  });

  it("sanitizes control characters while preserving paragraph breaks", () => {
    assert.equal(
      sanitizeTranscribedText("  Hello\u0000 world\u0007!\r\n\r\n\r\nNext   line  "),
      "Hello world!\n\nNext line",
    );
  });

  it("filters Whisper silence hallucinations while retaining real speech segments", () => {
    const pureSilence = extractAccurateTranscript({
      text: "Thank you.",
      segments: [{ text: " Thank you.", no_speech_prob: 0.88, avg_logprob: -0.7 }],
    });
    assert.equal(pureSilence, "");

    const mixedSpeech = extractAccurateTranscript({
      text: "Today was peaceful. Thank you.",
      segments: [
        { text: " Today was peaceful.", no_speech_prob: 0.04, avg_logprob: -0.18 },
        { text: " Thank you.", no_speech_prob: 0.72, avg_logprob: -0.6 },
        { text: " I went for a walk in the rain.", no_speech_prob: 0.08, avg_logprob: -0.22 },
      ],
    });
    assert.equal(mixedSpeech, "Today was peaceful. I went for a walk in the rain.");

    // Real intentional "Thank you." with low no_speech_prob must be preserved
    const realThanks = extractAccurateTranscript({
      text: "Thank you.",
      segments: [{ text: "Thank you.", no_speech_prob: 0.03, avg_logprob: -0.15 }],
    });
    assert.equal(realThanks, "Thank you.");
  });

  it("merges transcribed speech cleanly into empty or existing Note/Diary text", () => {
    assert.equal(mergeTranscribedText("", "First voice thought."), "First voice thought.");
    assert.equal(mergeTranscribedText("   ", "First voice thought."), "First voice thought.");
    assert.equal(
      mergeTranscribedText("Morning reflection.", "Added via microphone."),
      "Morning reflection.\n\nAdded via microphone.",
    );
    assert.equal(mergeTranscribedText("Existing draft", "   "), "Existing draft");
  });

  it("splits long audio into overlapping windows safely sized for serverless limits", () => {
    assert.deepEqual(computeAudioChunkWindows(0, 16_000, 45, 1.5), []);

    // Short 20s clip => single window
    assert.deepEqual(computeAudioChunkWindows(20 * 16_000, 16_000, 45, 1.5), [
      { startSample: 0, endSample: 320_000 },
    ]);

    // 120s clip @ 16kHz with 45s chunks & 1.5s overlap => 3 overlapping windows covering end
    const windows = computeAudioChunkWindows(120 * 16_000, 16_000, 45, 1.5);
    assert.equal(windows.length, 3);
    assert.equal(windows[0].startSample, 0);
    assert.equal(windows[0].endSample, 45 * 16_000);
    assert.equal(windows[1].startSample, 43.5 * 16_000);
    assert.equal(windows[1].endSample, 88.5 * 16_000);
    assert.equal(windows[2].startSample, 87 * 16_000);
    assert.equal(windows[2].endSample, 120 * 16_000);
  });

  it("stitches overlapping chunk transcripts without duplicating boundary words", () => {
    assert.equal(
      stitchTranscriptChunks([
        "Today I walked along the river and watched the",
        "and watched the sun go down behind the hills.",
      ]),
      "Today I walked along the river and watched the sun go down behind the hills.",
    );

    // Case and punctuation differences at boundary still deduplicate cleanly
    assert.equal(
      stitchTranscriptChunks([
        "We should meet tomorrow morning.",
        "Tomorrow morning, let's bring the sketches.",
      ]),
      "We should meet tomorrow morning. let's bring the sketches.",
    );

    // Non-overlapping chunks and empty chunks join cleanly
    assert.equal(
      stitchTranscriptChunks(["First thought.", "   ", "Second thought."]),
      "First thought. Second thought.",
    );
  });

  it("replaces trailing live transcript segments cleanly without clobbering prior text", () => {
    // Live word-by-word updates on empty draft
    let body = replaceLiveTranscriptSegment("", "", "Hello");
    assert.equal(body, "Hello");
    body = replaceLiveTranscriptSegment(body, "Hello", "Hello world");
    assert.equal(body, "Hello world");
    // Final Whisper replacement adds punctuation without duplicating
    body = replaceLiveTranscriptSegment(body, "Hello world", "Hello, world!");
    assert.equal(body, "Hello, world!");

    // Live updates appended to existing user note preserve earlier paragraphs
    let withPrior = replaceLiveTranscriptSegment("Existing journal paragraph.", "", "I feel");
    assert.equal(withPrior, "Existing journal paragraph.\n\nI feel");
    withPrior = replaceLiveTranscriptSegment(withPrior, "I feel", "I feel calm today");
    assert.equal(withPrior, "Existing journal paragraph.\n\nI feel calm today");

    // Discarding or toggling Transcribe Off clears only the temporary live segment
    const cleared = replaceLiveTranscriptSegment(withPrior, "I feel calm today", "");
    assert.equal(cleared, "Existing journal paragraph.");
  });

  it("parses persisted auto-transcribe user opt-in and opt-out preference cleanly", () => {
    assert.equal(parseVoiceAutoTranscribeValue(null), true);
    assert.equal(parseVoiceAutoTranscribeValue(undefined), true);
    assert.equal(parseVoiceAutoTranscribeValue("1"), true);
    assert.equal(parseVoiceAutoTranscribeValue("true"), true);
    assert.equal(parseVoiceAutoTranscribeValue("0"), false);
    assert.equal(parseVoiceAutoTranscribeValue("false"), false);
  });
});
