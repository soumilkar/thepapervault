import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extensionForAudioMime,
  extractAccurateTranscript,
  mergeTranscribedText,
  normalizeTranscribeAudioMime,
  sanitizeTranscribedText,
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

  it("parses persisted auto-transcribe user opt-in and opt-out preference cleanly", () => {
    assert.equal(parseVoiceAutoTranscribeValue(null), true);
    assert.equal(parseVoiceAutoTranscribeValue(undefined), true);
    assert.equal(parseVoiceAutoTranscribeValue("1"), true);
    assert.equal(parseVoiceAutoTranscribeValue("true"), true);
    assert.equal(parseVoiceAutoTranscribeValue("0"), false);
    assert.equal(parseVoiceAutoTranscribeValue("false"), false);
  });
});
