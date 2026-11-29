import { describe, expect, it } from "vitest";
import { fileNameFor, MIME_EXTENSIONS } from "../extension/file-name.js";
import { MEDIA_EXTENSIONS } from "../server.ts";

function responseWith(headers: Record<string, string>): Response {
  return new Response(null, { headers });
}

describe("extension filenames", () => {
  it("derives media extensions for extensionless URLs", () => {
    expect(
      fileNameFor(
        responseWith({ "content-type": "audio/mpeg" }),
        "https://media.example/download/recording",
      ),
    ).toBe("recording.mp3");
    expect(
      fileNameFor(
        responseWith({ "content-type": "video/webm; codecs=vp9" }),
        "https://media.example/watch/clip",
      ),
    ).toBe("clip.webm");
    expect(
      fileNameFor(
        responseWith({ "content-type": "video/ogg" }),
        "https://media.example/watch/extensionless-video",
      ),
    ).toBe("extensionless-video.ogv");
    expect(
      fileNameFor(
        responseWith({
          "content-type": "audio/mp4",
          "content-disposition": 'attachment; filename="voice-note"',
        }),
        "https://media.example/download",
      ),
    ).toBe("voice-note.m4a");
  });

  it("only derives extensions the server accepts", () => {
    for (const extension of new Set(MIME_EXTENSIONS.values())) {
      expect(
        MEDIA_EXTENSIONS,
        `${extension} is derived by the extension but rejected by the server`,
      ).toContain(extension);
    }
  });

  it("normalizes URL extensions against the response MIME", () => {
    expect(
      fileNameFor(
        responseWith({ "content-type": "video/ogg" }),
        "https://media.example/movie.ogg",
      ),
    ).toBe("movie.ogv");
    expect(
      fileNameFor(
        responseWith({ "content-type": "audio/ogg" }),
        "https://media.example/recording.ogg",
      ),
    ).toBe("recording.ogg");
    expect(
      fileNameFor(
        responseWith({ "content-type": "video/mp4" }),
        "https://media.example/movie.mp3",
      ),
    ).toBe("movie.mp4");
    expect(
      fileNameFor(
        responseWith({ "content-type": "audio/mp4" }),
        "https://media.example/recording.mp4",
      ),
    ).toBe("recording.m4a");
  });

  it("normalizes disposition extensions against the response MIME", () => {
    expect(
      fileNameFor(
        responseWith({
          "content-type": "video/ogg",
          "content-disposition": 'attachment; filename="movie.ogg"',
        }),
        "https://media.example/download",
      ),
    ).toBe("movie.ogv");
    expect(
      fileNameFor(
        responseWith({
          "content-type": "audio/ogg",
          "content-disposition": 'attachment; filename="recording.ogg"',
        }),
        "https://media.example/download",
      ),
    ).toBe("recording.ogg");
    expect(
      fileNameFor(
        responseWith({
          "content-type": "audio/mpeg",
          "content-disposition": 'attachment; filename="recording.mp4"',
        }),
        "https://media.example/download",
      ),
    ).toBe("recording.mp3");
    expect(
      fileNameFor(
        responseWith({
          "content-type": "video/webm",
          "content-disposition": 'attachment; filename="movie.wav"',
        }),
        "https://media.example/download",
      ),
    ).toBe("movie.webm");
  });

  it("preserves safe matching filenames", () => {
    expect(
      fileNameFor(
        responseWith({ "content-type": "audio/mpeg" }),
        "https://media.example/Recording.MP3",
      ),
    ).toBe("Recording.MP3");
    expect(
      fileNameFor(
        responseWith({ "content-type": "video/ogg" }),
        "https://media.example/Movie.ogv",
      ),
    ).toBe("Movie.ogv");
  });
});
