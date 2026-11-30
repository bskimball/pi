#!/usr/bin/env python3
"""Generate one PNG with Codex's signed-in, built-in image tool."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import UUID


PROMPT_PREFIX = (
    "Use $imagegen and call Codex's built-in image_gen tool exactly once to produce one PNG. "
    "Use attachments only as specified in the brief. Do not use an API key, fallback CLI, "
    "shell, or hand-drawn substitute. Leave the image in the tool's default output directory.\n\n"
    "Image brief:\n"
)
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def png_metadata(path):
    with path.open("rb") as image:
        header = image.read(24)
        size = os.fstat(image.fileno()).st_size
    width = int.from_bytes(header[16:20], "big")
    height = int.from_bytes(header[20:24], "big")
    if len(header) != 24 or header[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" or not width or not height:
        raise RuntimeError("Codex output is not a valid PNG (signature or IHDR dimensions)")
    return width, height, size


def generated_png(stdout, codex_home):
    events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    threads = [event["thread_id"] for event in events if event["type"] == "thread.started"]
    if len(threads) != 1 or not any(event["type"] == "turn.completed" for event in events):
        raise RuntimeError("Codex did not complete a single image generation turn")

    # The CLI does not emit the saved path as a JSON event. Use the run's ID,
    # not a model-reported path or the newest image in the shared directory.
    folder = (codex_home / "generated_images").resolve() / str(UUID(threads[0]))
    images = [p for p in folder.glob("*.png") if p.is_file() and not p.is_symlink()]
    if folder.is_symlink() or len(images) != 1:
        raise RuntimeError(f"Expected one PNG from the Codex built-in image tool, found {len(images)}")
    return images[0]


def generate(prompt, references):
    codex = shutil.which("codex")
    if not codex:
        raise RuntimeError("Codex CLI is not on PATH")
    env = os.environ.copy()
    for key in ("CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"):
        env.pop(key, None)
    codex_home = Path(env.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()
    env["CODEX_HOME"] = str(codex_home)

    with tempfile.TemporaryDirectory(prefix="picasso-codex-") as workdir:
        options = dict(cwd=workdir, env=env, capture_output=True, encoding="utf-8", errors="replace")
        status = subprocess.run([codex, "login", "status"], timeout=15, **options)
        if status.returncode or "Logged in using ChatGPT" not in status.stdout + status.stderr:
            raise RuntimeError("Codex is not signed in with ChatGPT. Run codex login outside Picasso.")

        command = [codex, "exec", "--ignore-user-config", "--ephemeral", "--sandbox", "read-only",
                   "--skip-git-repo-check", "--color", "never", "--json", "-c", "agents.enabled=false"]
        for index, source in enumerate(references, 1):
            suffix = source.suffix.lower()
            if suffix not in IMAGE_EXTENSIONS:
                raise RuntimeError(f"Unsupported reference image extension: {suffix}")
            name = f"reference-{index}{suffix}"
            shutil.copyfile(source, Path(workdir) / name)
            command.append(f"--image={name}")
        # Pass the prompt over stdin so shell syntax in image copy or prose is literal on every OS.
        result = subprocess.run([*command, "-"], input=PROMPT_PREFIX + prompt, timeout=180, **options)
        if result.returncode:
            raise RuntimeError(f"Codex image generation failed (exit {result.returncode}); no fallback was used")
        return generated_png(result.stdout, codex_home)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prompt-file", required=True, type=Path, help="UTF-8 image brief")
    parser.add_argument("--out", required=True, type=Path, help="Exact output PNG path")
    parser.add_argument("--image", action="append", default=[], type=Path, help="Attach a reference; repeatable")
    parser.add_argument("--replace", action="store_true", help="Allow replacement of an existing output PNG")
    args = parser.parse_args()

    try:
        out = args.out.absolute()
        if out.suffix.lower() != ".png":
            raise RuntimeError("Output path must end in .png")
        if out.is_symlink() or (out.exists() and (not args.replace or not out.is_file())):
            raise RuntimeError(f"Will not overwrite: {out}")
        prompt = args.prompt_file.read_text(encoding="utf-8-sig").strip()
        if not prompt:
            raise RuntimeError("Image brief is empty")
        source = generate(prompt, args.image)
        png_metadata(source)
        out.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as image, out.open("wb" if args.replace else "xb") as destination:
            shutil.copyfileobj(image, destination)
        width, height, size = png_metadata(out)
    except subprocess.TimeoutExpired:
        print("error: Codex timed out; no fallback was used", file=sys.stderr)
        return 1
    except (OSError, RuntimeError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    print("backend: Codex built-in image generation (ChatGPT sign-in)")
    print(f"saved: {out}")
    print(f"png: {width}x{height}, {size} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
