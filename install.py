#!/usr/bin/env python3
"""
nSpeech Service Installer
=========================
Installs the text-to-speech service with per-engine isolation.
Supports: kokoro, chatterbox, dots, or all engines.

Layout:
    venv/
      kokoro/
        env/          # Python virtual environment
        models/       # ONNX weights, voice bins
      chatterbox/
        env/
        models/

Usage:
    python install.py install --engine kokoro
    python install.py install --engine chatterbox --models
    python install.py install --engine all
    python install.py update --engine kokoro
    python install.py verify --engine kokoro
"""

import argparse
import os
import platform
import shutil
import subprocess
import sys
import venv
from pathlib import Path

PROJECT_ROOT = Path(__file__).parent.resolve()
REQUIREMENTS_DIR = PROJECT_ROOT / "requirements"
VENV_BASE = PROJECT_ROOT / "venv"

# Installable engines. 'chatterbox' creates a shared venv for all three
# model variants (chatterbox-turbo, chatterbox-eng, chatterbox-mtl).
# At runtime, each variant is a separate engine entry in registry.json.
ENGINES = ["kokoro", "chatterbox", "dots", "f5tts", "vibevoice", "audio8", "supertonic", "all"]

# Chatterbox variants — all share venv/chatterbox/env/ but have separate
# voice directories. Created during chatterbox install.
CHATTERBOX_VARIANTS = ["chatterbox-turbo", "chatterbox-eng", "chatterbox-mtl"]

# Per-engine Python version override.
# Engines not listed here use the system Python (whatever runs install.py).
# dots.tts requires 3.10-3.12 (does NOT support 3.13).
ENGINE_PYTHON_VERSIONS = {
    "dots": "3.12",
}

ENGINE_PATCHES = {
    "chatterbox": ["patch_chatterbox"],
    "kokoro": [],
    "dots": [],
    "f5tts": [],
    "vibevoice": [],
    "audio8": [],
    "supertonic": [],
}


def _env_dir(engine):
    return VENV_BASE / engine / "env"


def _models_dir(engine):
    return VENV_BASE / engine / "models"


def _voices_dir(engine):
    return VENV_BASE / engine / "voices"


def _python(engine):
    d = _env_dir(engine)
    if platform.system() == "Windows":
        return d / "Scripts" / "python.exe"
    return d / "bin" / "python"


def _pip(engine):
    d = _env_dir(engine)
    if platform.system() == "Windows":
        return d / "Scripts" / "pip.exe"
    return d / "bin" / "pip"


def _resolve_engine_python(engine):
    """
    Find the Python executable for an engine's venv.

    Engines listed in ENGINE_PYTHON_VERSIONS get a venv created with that
    specific Python version (found via the Windows py launcher or PATH).
    Engines not listed return None — the system Python is used.

    This is the whole point of per-engine venvs: each engine gets the runtime
    it actually needs, not whatever the OS happens to default to.
    """
    version = ENGINE_PYTHON_VERSIONS.get(engine)
    if not version:
        return None

    if platform.system() == "Windows":
        # Use the py launcher to find the exact version
        result = run(["py", f"-{version}", "-c", "import sys; print(sys.executable)"],
                     capture=True, check=False)
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
        raise RuntimeError(
            f"Python {version} not found via 'py -{version}'. "
            f"Install it or add it to PATH."
        )
    else:
        # On Unix, try python3.X directly
        candidate = f"python{version}"
        result = run(["which", candidate], capture=True, check=False)
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
        raise RuntimeError(
            f"Python {version} not found. Install {candidate} or add it to PATH."
        )


# ── Helpers ──────────────────────────────────────────────────────────────────


def run(cmd, cwd=None, check=True, capture=False):
    print(f"  $ {' '.join(str(c) for c in cmd)}")
    kwargs = {"cwd": cwd, "check": check}
    if capture:
        kwargs["capture_output"] = True
        kwargs["text"] = True
    return subprocess.run(cmd, **kwargs)


def create_env_file():
    env_path = PROJECT_ROOT / ".env"
    example_path = PROJECT_ROOT / ".env.example"
    if not env_path.exists() and example_path.exists():
        print("[*] Creating default .env file from .env.example ...")
        shutil.copy(example_path, env_path)


def load_env():
    env_path = PROJECT_ROOT / ".env"
    if env_path.exists():
        with open(env_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if "=" in line:
                    k, v = line.split("=", 1)
                    os.environ[k.strip()] = v.strip()


# ── Venv Management ──────────────────────────────────────────────────────────


def create_venv(engine):
    env_path = _env_dir(engine)

    if env_path.exists():
        print(f"[!] venv already exists at {env_path}")
        response = input("    Delete and recreate? [y/N]: ").strip().lower()
        if response == "y":
            shutil.rmtree(env_path)
            print("    Deleted existing env.")
        else:
            print("    Keeping existing env.")
            return False

    VENV_BASE.mkdir(parents=True, exist_ok=True)
    (VENV_BASE / engine).mkdir(parents=True, exist_ok=True)

    # Resolve which Python to use for this engine's venv.
    # Most engines use the system Python. Some (dots.tts) need a specific version.
    target_python = _resolve_engine_python(engine)

    print(f"[*] Creating venv at {env_path} ...")
    if target_python:
        print(f"    Using Python: {target_python}")
        run([target_python, "-m", "venv", "--copies", str(env_path)])
    else:
        print(f"    Using system Python: {sys.executable}")
        venv.create(env_path, with_pip=True)
    print(f"[+] venv created: venv/{engine}/env/")
    return True


def ensure_models_dir(engine):
    d = _models_dir(engine)
    d.mkdir(parents=True, exist_ok=True)
    return d


# ── Install Steps ────────────────────────────────────────────────────────────


def install_core(python):
    print("[*] Installing core requirements ...")
    run([str(python), "-m", "pip", "install", "--no-cache-dir", "--upgrade", "pip"])

    core_req = REQUIREMENTS_DIR / "core.txt"
    if core_req.exists():
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "-r", str(core_req)])

    print("[+] Core requirements installed.")


def install_engine_deps(python, engine):
    print(f"[*] Installing {engine} requirements ...")

    engine_req = REQUIREMENTS_DIR / f"{engine}.txt"
    if engine_req.exists():
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "-r", str(engine_req)])
    else:
        print(f"    [!] No requirements file found: {engine_req}")

    if engine == "kokoro":
        print("[*] Installing PyTorch CPU for Kokoro ...")
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/cpu"])

    elif engine == "chatterbox":
        run([str(python), "-m", "pip", "uninstall", "-y", "torch", "torchaudio"])
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/nightly/cu128"])

    elif engine == "dots":
        run([str(python), "-m", "pip", "uninstall", "-y", "torch", "torchaudio"])
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/cu128"])

    elif engine == "f5tts":
        # F5-TTS needs torch with CUDA. Use nightly cu128 for RTX 4090.
        run([str(python), "-m", "pip", "uninstall", "-y", "torch", "torchaudio"])
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/cu128"])

    elif engine == "vibevoice":
        # VibeVoice needs torch with CUDA + flash-attn for best quality.
        run([str(python), "-m", "pip", "uninstall", "-y", "torch", "torchaudio"])
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/cu128"])

    elif engine == "audio8":
        # Audio8 needs torch>=2.5 with CUDA.
        run([str(python), "-m", "pip", "uninstall", "-y", "torch", "torchaudio"])
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "torch", "torchaudio",
             "--index-url", "https://download.pytorch.org/whl/cu128"])

    print("[+] Engine requirements installed.")


def patch_chatterbox(python):
    patches_applied = 0

    result = run(
        [str(python), "-c", "import perth; print(perth.__file__)"],
        capture=True, check=False
    )
    if result.returncode != 0:
        print("[!] perth not installed yet, skipping patches.")
        return 0

    perth_init = Path(result.stdout.strip()).resolve()
    perth_dir = perth_init.parent

    content = perth_init.read_text(encoding="utf-8")
    if "from .perth_net" in content:
        lines_to_keep = []
        skip = False
        for line in content.splitlines():
            stripped = line.strip()
            if stripped.startswith("try:"):
                continue
            if "from .perth_net" in stripped:
                lines_to_keep.append("PerthImplicitWatermarker = DummyWatermarker")
                skip = True
                continue
            if skip and stripped in ("except ImportError:", "except Exception:"):
                continue
            if skip and stripped.startswith("PerthImplicitWatermarker = None"):
                skip = False
                continue
            if skip and stripped == "":
                skip = False
                lines_to_keep.append(line)
                continue
            if skip:
                continue
            if stripped.startswith("if PerthImplicitWatermarker") or stripped.startswith("if __all__"):
                continue
            if "PerthImplicitWatermarker" in stripped and "append" in stripped:
                continue
            lines_to_keep.append(line)
        content = "\n".join(lines_to_keep) + "\n"
        perth_init.write_text(content, encoding="utf-8")
        patches_applied += 1
        print("    [+] Patched perth __init__ (disabled PerthImplicitWatermarker)")

    perth_net_init = perth_dir / "perth_net" / "__init__.py"
    if perth_net_init.exists():
        net_content = perth_net_init.read_text(encoding="utf-8")
        if "from .perth_net_implicit" in net_content:
            net_content = net_content.replace(
                "from .perth_net_implicit.perth_watermarker import PerthImplicitWatermarker",
                "# PerthImplicitWatermarker import disabled (deadlocks on Windows/Python 3.13)"
            )
            perth_net_init.write_text(net_content, encoding="utf-8")
            patches_applied += 1
            print("    [+] Patched perth_net __init__ (disabled implicit import)")

    result = run(
        [str(python), "-c", "import chatterbox; print(chatterbox.__file__)"],
        capture=True, check=False
    )
    if result.returncode != 0:
        print("[!] chatterbox not installed yet, skipping patches.")
        return patches_applied

    tts_path = Path(result.stdout.strip())
    tts_py = tts_path.parent / "tts.py"

    if not tts_py.exists():
        return patches_applied

    content = tts_py.read_text(encoding="utf-8")
    if "perth.PerthImplicitWatermarker()" in content:
        content = content.replace(
            "self.watermarker = perth.PerthImplicitWatermarker()",
            "self.watermarker = perth.DummyWatermarker()"
        )
        patches_applied += 1
        print("    [+] Patched chatterbox watermarker -> DummyWatermarker")

    tts_py.write_text(content, encoding="utf-8")
    print(f"[+] {patches_applied} patch(es) applied.")
    return patches_applied


def _install_pynini_windows(python):
    """
    Install pynini into the dots venv on Windows.

    pynini (dependency: WeTextProcessing → dots.tts) cannot build from source
    on Windows/MSVC — it requires OpenFST headers/libraries and uses GCC-specific
    compile flags. conda-forge provides pre-built pynini + openfst for win-64.

    Strategy: use micromamba (tiny standalone conda-compatible binary) to create
    a throwaway environment with pynini, then copy the .pyd files and DLLs into
    the dots venv. WeTextProcessing and dots.tts are then installed via pip.
    """
    site_packages = python.parent.parent / "Lib" / "site-packages"

    # Check if pynini is already installed and working
    result = run([str(python), "-c", "import pynini"], capture=True, check=False)
    if result.returncode == 0:
        print("    [+] pynini already installed and working.")
        _install_wetextprocessing(python)
        return

    print("    [*] Bootstrapping pynini via micromamba (one-time setup) ...")

    # Download micromamba if needed
    micromamba_exe = VENV_BASE / "micromamba.exe"
    if not micromamba_exe.exists():
        print("        Downloading micromamba ...")
        import urllib.request
        url = "https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-win-64"
        urllib.request.urlretrieve(url, str(micromamba_exe))
        print(f"        [+] micromamba downloaded ({micromamba_exe.stat().st_size} bytes)")

    mamba_root = VENV_BASE / "micromamba-root"
    mamba_root.mkdir(parents=True, exist_ok=True)
    env_name = "pynini-bootstrap"
    mamba_env_dir = mamba_root / "envs" / env_name

    if not mamba_env_dir.exists():
        env = os.environ.copy()
        env["MAMBA_ROOT_PREFIX"] = str(mamba_root)
        print("        Creating micromamba env with pynini ...")
        run([str(micromamba_exe), "create", "-n", env_name, "-c", "conda-forge",
             "pynini=2.1.7", f"python={sys.version_info.major}.{sys.version_info.minor}",
             "-y"], env=env)

    # Copy pynini .pyd files and DLLs from micromamba env to dots venv
    mamba_sp = mamba_env_dir / "Lib" / "site-packages"
    mamba_bin = mamba_env_dir / "Library" / "bin"

    import shutil
    for pkg in ["pynini", "pywrapfst"]:
        src = mamba_sp / pkg
        if src.exists():
            dst = site_packages / pkg
            if dst.exists():
                shutil.rmtree(dst)
            shutil.copytree(src, dst)

    for pattern in ["_pynini*.pyd", "_pywrapfst*.pyd"]:
        for f in mamba_sp.glob(pattern):
            shutil.copy2(f, site_packages / f.name)

    for dist_info in mamba_sp.glob("pynini-*.dist-info"):
        if (site_packages / dist_info.name).exists():
            shutil.rmtree(site_packages / dist_info.name)
        shutil.copytree(dist_info, site_packages / dist_info.name)

    if mamba_bin.exists():
        for dll in mamba_bin.glob("*.dll"):
            shutil.copy2(dll, site_packages / dll.name)

    # Verify pynini works
    result = run([str(python), "-c", "import pynini"], capture=True, check=False)
    if result.returncode != 0:
        raise RuntimeError("pynini installation failed after micromamba bootstrap")

    print("    [+] pynini installed via micromamba bootstrap.")

    _install_wetextprocessing(python)


def _install_wetextprocessing(python):
    """
    Install WeTextProcessing via pip. Must be called AFTER pynini is available.
    """
    result = run([str(python), "-c", "import tn"], capture=True, check=False)
    if result.returncode == 0:
        print("    [+] WeTextProcessing already installed.")
        return

    print("    [*] Installing WeTextProcessing ...")
    run([str(python), "-m", "pip", "install", "--no-cache-dir", "WeTextProcessing"])
    print("    [+] WeTextProcessing installed.")


def download_models(python, engine):
    print(f"[*] Downloading {engine} models ...")
    model_dir = ensure_models_dir(engine)

    if engine == "chatterbox":
        # Download all three model checkpoints so first-use doesn't trigger
        # a HuggingFace download (which exceeds the 30s stream stall timeout).
        chatterbox_models = [
            ("Turbo (350M)",    "from chatterbox.tts_turbo import ChatterboxTurboTTS; ChatterboxTurboTTS.from_pretrained(device='cpu')"),
            ("English (500M)",  "from chatterbox.tts import ChatterboxTTS; ChatterboxTTS.from_pretrained(device='cpu')"),
            ("Multilingual (500M)", "from chatterbox.mtl_tts import ChatterboxMultilingualTTS; ChatterboxMultilingualTTS.from_pretrained(device='cpu')"),
        ]
        for label, import_cmd in chatterbox_models:
            print(f"    Downloading Chatterbox {label} ...")
            run([
                str(python), "-c",
                f"import sys; sys.path.insert(0, 'src'); "
                f"import os; os.environ['NSPEECH_MODEL_DIR'] = r'{model_dir}'; "
                f"{import_cmd}"
            ], cwd=str(PROJECT_ROOT))

        # Create per-variant voice directories
        for variant in CHATTERBOX_VARIANTS:
            variant_voices = VENV_BASE / variant / "voices"
            variant_voices.mkdir(parents=True, exist_ok=True)
            print(f"    [+] Voice dir: venv/{variant}/voices/")

    elif engine == "kokoro":
        urls = [
            ("https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx",
             model_dir / "kokoro-v1.0.onnx"),
            ("https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
             model_dir / "voices-v1.0.bin")
        ]

        import urllib.request
        for url, dest in urls:
            if dest.exists() and dest.stat().st_size > 0:
                print(f"    [+] {dest.name} already exists.")
                continue

            print(f"    [*] Downloading {dest.name} ...")
            try:
                with urllib.request.urlopen(url) as response, open(dest, 'wb') as out_file:
                    shutil.copyfileobj(response, out_file)
                print(f"    [+] Downloaded {dest.name}")
            except Exception as e:
                print(f"    [-] Failed to download {dest.name}: {e}")
                if dest.exists():
                    dest.unlink()
                sys.exit(1)

    elif engine == "supertonic":
        # The repository and weights are archived; scripts/fetch-supertonic.py
        # pins the HF revision and pulls only the 16 files inference needs
        # (382 MB). No SDK: every `supertonic` release still resolves the
        # retired `Supertone` namespace for its auto-download.
        run([str(python), str(PROJECT_ROOT / "scripts" / "fetch-supertonic.py")])

    elif engine == "dots":
        # dots.tts repo is cloned into the model directory.
        # The adapter expects venv/dots/models/dots.tts/src/ on sys.path.
        dots_repo_dir = model_dir / "dots.tts"
        if not dots_repo_dir.exists():
            print(f"    [*] Cloning dots.tts repo ...")
            run(["git", "clone", "https://github.com/rednote-hilab/dots.tts.git", str(dots_repo_dir)])
        else:
            print(f"    [+] dots.tts repo already exists at {dots_repo_dir}")

        # pynini (dependency of WeTextProcessing → dots.tts) cannot build from
        # source on Windows/MSVC — it needs OpenFST and GCC-specific compile flags.
        # conda-forge provides pre-built pynini + openfst for win-64.
        # Use micromamba (tiny standalone conda-compatible binary) to bootstrap
        # pynini, then install WeTextProcessing + dots.tts around it.
        _install_pynini_windows(python)

        # Install dots.tts package itself (deps already handled by dots.txt + pynini step).
        print(f"    [*] Installing dots.tts package ...")
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "--no-deps",
             "-e", str(dots_repo_dir)])

        # Pre-download the default checkpoint (mf = 4 NFE, fastest)
        print(f"    [*] Pre-downloading dots.tts-mf checkpoint ...")
        dots_src = dots_repo_dir / "src"
        run([
            str(python), "-c",
            f"import sys; sys.path.insert(0, 'src'); "
            f"import os; os.environ['NSPEECH_MODEL_DIR'] = r'{model_dir}'; "
            f"os.environ['NSPEECH_DOTS_CHECKPOINT'] = 'rednote-hilab/dots.tts-mf'; "
            f"sys.path.insert(0, r'{dots_src}'); "
            f"sys.path.insert(0, r'{dots_repo_dir}'); "
            f"from dots_tts.runtime import DotsTtsRuntime; "
            f"DotsTtsRuntime.from_pretrained('rednote-hilab/dots.tts-mf', precision='float32', optimize=False)"
        ], cwd=str(PROJECT_ROOT))

    elif engine == "f5tts":
        # F5-TTS auto-downloads from HuggingFace on first use.
        # Pre-trigger the download so first request doesn't stall.
        print(f"    [*] Pre-downloading F5-TTS model from HuggingFace ...")
        run([
            str(python), "-c",
            f"import sys; sys.path.insert(0, 'src'); "
            f"from f5_tts.api import F5TTS; "
            f"F5TTS(device='cpu')"
        ], cwd=str(PROJECT_ROOT))

    elif engine == "audio8":
        # Audio8 auto-downloads from HuggingFace on first use (trust_remote_code).
        # Pre-trigger the download so first request doesn't stall.
        print(f"    [*] Pre-downloading Audio8 model from HuggingFace ...")
        run([
            str(python), "-c",
            f"import sys; sys.path.insert(0, 'src'); "
            f"from transformers import AutoModel, AutoProcessor; "
            f"AutoProcessor.from_pretrained('Audio8/Audio8-TTS-Preview-0.1b', trust_remote_code=True); "
            f"AutoModel.from_pretrained('Audio8/Audio8-TTS-Preview-0.1b', trust_remote_code=True, dtype=__import__('torch').bfloat16)"
        ], cwd=str(PROJECT_ROOT))

    elif engine == "vibevoice":
        # VibeVoice model is cloned from HuggingFace into the model directory.
        vv_dir = model_dir / "VibeVoice"
        if not vv_dir.exists():
            print(f"    [*] Cloning VibeVoice-1.5B from HuggingFace ...")
            run(["git", "clone",
                 "https://huggingface.co/vibevoice/VibeVoice-1.5B",
                 str(vv_dir)])
        else:
            print(f"    [+] VibeVoice model already exists at {vv_dir}")

    print("[+] Models ready.")


def verify_engine(python, engine):
    print(f"[*] Verifying {engine} installation ...")

    checks = []
    if engine == "chatterbox":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("Chatterbox", "import chatterbox; print('chatterbox OK')"))
    elif engine == "kokoro":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("Kokoro ONNX", "import kokoro_onnx; print('kokoro OK')"))
    elif engine == "dots":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("soundfile", "import soundfile; print('soundfile OK')"))
        repo_dir = _models_dir(engine) / "dots.tts"
        if repo_dir.exists():
            print(f"    [+] dots.tts repo found at {repo_dir}")
        else:
            print(f"    [-] dots.tts repo NOT found at {repo_dir}")
            all_ok = False

    elif engine == "f5tts":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("F5-TTS", "import f5_tts; print('f5_tts OK')"))

    elif engine == "vibevoice":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("VibeVoice", "import vibevoice; print('vibevoice OK')"))
        vv_dir = _models_dir(engine) / "VibeVoice"
        if vv_dir.exists():
            print(f"    [+] VibeVoice model found at {vv_dir}")
        else:
            print(f"    [-] VibeVoice model NOT found at {vv_dir}")
            all_ok = False

    elif engine == "audio8":
        checks.append(("PyTorch", "import torch; print(f'PyTorch {torch.__version__}')"))
        checks.append(("Transformers", "import transformers; print(f'transformers {transformers.__version__}')"))

    checks.append(("soundfile", "import soundfile; print('soundfile OK')"))

    all_ok = True
    for name, code in checks:
        result = run([str(python), "-c", code], capture=True, check=False)
        if result.returncode == 0:
            print(f"    [+] {name}: {result.stdout.strip()}")
        else:
            print(f"    [-] {name}: FAILED")
            all_ok = False

    return all_ok


# ── Full Install Pipeline ────────────────────────────────────────────────────


def install_engine_full(engine, args):
    create_venv(engine)
    _voices_dir(engine).mkdir(parents=True, exist_ok=True)
    python = _python(engine)

    if not python.exists():
        print(f"[-] Python not found at {python}")
        return False

    install_core(python)
    install_engine_deps(python, engine)

    for patch_func in ENGINE_PATCHES.get(engine, []):
        if patch_func == "patch_chatterbox":
            patch_chatterbox(python)

    if args.models or engine in ("kokoro", "supertonic"):
        download_models(python, engine)

    all_ok = verify_engine(python, engine)
    print(f"[+] {engine} installation {'PASSED' if all_ok else 'FAILED'}")
    return all_ok


# ── Commands ─────────────────────────────────────────────────────────────────


def cmd_install(args):
    print("=" * 60)
    print("nSpeech Service Installer")
    print("=" * 60)
    print()

    create_env_file()
    load_env()

    engine = args.engine
    print(f"[*] Engine: {engine}")
    print()

    if engine == "all":
        # 'all' installs the default engine (kokoro) plus all optional local engines.
        # Cloud providers (minimax, elevenlabs, gemini, xai) need no installation —
        # just API keys in .env.
        engines_to_install = ["kokoro", "chatterbox", "dots"]
    else:
        engines_to_install = [engine]

    results = {}
    for eng in engines_to_install:
        print()
        print("=" * 40)
        print(f"Installing: {eng}")
        print("=" * 40)
        try:
            results[eng] = install_engine_full(eng, args)
        except Exception as e:
            print(f"[-] {eng} installation failed: {e}")
            results[eng] = False

    print()
    print("=" * 60)
    print("Installation Summary")
    print("=" * 60)
    for eng, success in results.items():
        status = "PASSED" if success else "FAILED"
        print(f"  {eng:12} venv/{eng}/env/  [{status}]")

    print()
    print("To start the server:")
    print("  node server/index.js")
    print()
    print("The server reads .env for NSPEECH_ENGINE (default: kokoro).")
    print("Cloud providers (minimax, elevenlabs, gemini, xai) need API keys in .env.")

    if all(results.values()):
        print()
        print("Installation complete!")
    else:
        print()
        print("Some installations failed. Check errors above.")
        sys.exit(1)


def cmd_update(args):
    engine = args.engine
    env_path = _env_dir(engine)

    if not env_path.exists():
        print(f"[!] No installation found for {engine}. Run 'install --engine {engine}' first.")
        sys.exit(1)

    python = _python(engine)

    print(f"[*] Updating {engine} ...")
    run([str(python), "-m", "pip", "install", "--no-cache-dir", "--upgrade", "pip"])

    core_req = REQUIREMENTS_DIR / "core.txt"
    if core_req.exists():
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "--upgrade", "-r", str(core_req)])

    engine_req = REQUIREMENTS_DIR / f"{engine}.txt"
    if engine_req.exists():
        run([str(python), "-m", "pip", "install", "--no-cache-dir", "--upgrade", "-r", str(engine_req)])

    for patch_func in ENGINE_PATCHES.get(engine, []):
        if patch_func == "patch_chatterbox":
            patch_chatterbox(python)

    verify_engine(python, engine)
    print("[+] Update complete.")


def cmd_verify(args):
    engine = args.engine
    env_path = _env_dir(engine)

    if not env_path.exists():
        print(f"[!] No installation found for {engine}. Run 'install --engine {engine}' first.")
        sys.exit(1)

    python = _python(engine)
    all_ok = verify_engine(python, engine)

    if all_ok:
        print(f"[+] {engine} verification PASSED")
    else:
        print(f"[-] {engine} verification FAILED")
        sys.exit(1)


def cmd_models(args):
    engine = args.engine
    env_path = _env_dir(engine)

    if not env_path.exists():
        print(f"[!] No installation found for {engine}. Run 'install --engine {engine}' first.")
        sys.exit(1)

    python = _python(engine)
    download_models(python, engine)


# ── Main ─────────────────────────────────────────────────────────────────────


def main():
    parser = argparse.ArgumentParser(description="Install/update nSpeech TTS service")
    subparsers = parser.add_subparsers(dest="command", required=True)

    p_install = subparsers.add_parser("install", help="Fresh install (default: kokoro only)")
    p_install.add_argument("--engine", "-e", default="kokoro",
                           choices=ENGINES,
                           help="Engine to install (default: kokoro). "
                                "Use 'all' for every local engine. "
                                "Cloud providers need no install — just API keys in .env.")
    p_install.add_argument("--models", action="store_true", help="Pre-download model weights")

    p_update = subparsers.add_parser("update", help="Update packages")
    p_update.add_argument("--engine", "-e", required=True,
                         choices=["kokoro", "chatterbox", "dots"],
                         help="Engine to update")

    p_verify = subparsers.add_parser("verify", help="Verify installation")
    p_verify.add_argument("--engine", "-e", required=True,
                         choices=["kokoro", "chatterbox", "dots"],
                         help="Engine to verify")

    p_models = subparsers.add_parser("models", help="Download model weights")
    p_models.add_argument("--engine", "-e", required=True,
                          choices=["kokoro", "chatterbox", "dots"],
                          help="Engine to download models for")

    args = parser.parse_args()

    commands = {
        "install": cmd_install,
        "update": cmd_update,
        "verify": cmd_verify,
        "models": cmd_models,
    }

    commands[args.command](args)


if __name__ == "__main__":
    main()
