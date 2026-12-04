set -euo pipefail
export PATH=/usr/local/cuda/bin:$PATH PIP_BREAK_SYSTEM_PACKAGES=1
apt-get -qq update && apt-get -qq install -y libopengl0 >/dev/null
cd /workspace && mkdir -p in out
git clone -q https://github.com/VAST-AI-Research/TripoSG.git && git -C TripoSG checkout -q fc5c409
pip install -q --root-user-action=ignore "diffusers==0.33.1" "transformers==4.51.3" einops huggingface_hub opencv-python-headless trimesh omegaconf scikit-image peft jaxtyping typeguard pymeshlab
pip install -q --root-user-action=ignore --no-deps torchvision==0.24.1 --index-url https://download.pytorch.org/whl/cu128
pip install -q --root-user-action=ignore --no-build-isolation diso
python -c "from huggingface_hub import snapshot_download; snapshot_download('VAST-AI/TripoSG', local_dir='/workspace/TripoSG/pretrained_weights/TripoSG')"
nvidia-smi --query-gpu=name,memory.total --format=csv,noheader; echo SETUP_OK
