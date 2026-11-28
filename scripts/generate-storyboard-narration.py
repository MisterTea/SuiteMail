#!/usr/bin/env python3
"""Generate voice-over WAVs for the website storyboards with VoxCPM2 (open-source TTS).

Reads each storyboard's `narration` from landing/src/data/storyboards.ts and writes
<out>/storyboard-NN.wav, all in one voice (cloned from a reference clip so the 20 clips match).
Feed the result to the recorder:  npm run record:storyboards -- --desktop --narration-dir <out>

Setup (Python 3.10-3.12; Apple Silicon uses MPS):
  uv venv --python 3.12 venv && VIRTUAL_ENV=$PWD/venv uv pip install voxcpm soundfile
  venv/bin/python scripts/generate-storyboard-narration.py --out recordings/tts/audio [--ref ref.wav]

Without --ref, a reference voice is first designed from VOICE_DESCRIPTION and saved as <out>/../ref.wav.
"""
import argparse, json, subprocess, time
from pathlib import Path

import soundfile as sf
from voxcpm import VoxCPM

ROOT = Path(__file__).resolve().parent.parent
VOICE_DESCRIPTION = "A warm, clear, friendly female narrator, calm and confident, medium pace, like a product demo voice-over"
REF_TEXT = "Browse your inbox with instant local speed. Tap any conversation to open the reading pane."

ap = argparse.ArgumentParser()
ap.add_argument("--out", default="recordings/tts/audio")
ap.add_argument("--ref", default=None, help="reference WAV to clone; default: design one")
ap.add_argument("--device", default="auto")
args = ap.parse_args()

out = (ROOT / args.out).resolve()
out.mkdir(parents=True, exist_ok=True)

js = (
    "import('./landing/src/data/storyboards.ts').then(m=>console.log(JSON.stringify("
    "m.STORYBOARDS.map(s=>({id:s.id,text:s.narration})))))"
)
items = json.loads(subprocess.check_output(["node", "--experimental-strip-types", "-e", js], cwd=ROOT))

model = VoxCPM.from_pretrained("openbmb/VoxCPM2", load_denoiser=False, device=args.device, optimize=False)
sr = model.tts_model.sample_rate

ref = Path(args.ref) if args.ref else out.parent / "ref.wav"
if not ref.exists():
    wav = model.generate(text=f"({VOICE_DESCRIPTION}){REF_TEXT}", cfg_value=2.0, inference_timesteps=10)
    sf.write(ref, wav, sr)

for item in items:
    t = time.time()
    wav = model.generate(text=item["text"], reference_wav_path=str(ref), cfg_value=2.0, inference_timesteps=10)
    sf.write(out / f"storyboard-{item['id']:02d}.wav", wav, sr)
    print(f"{item['id']:02d}: {len(wav) / sr:.1f}s audio in {time.time() - t:.1f}s", flush=True)
