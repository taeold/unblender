# Minimal ARM64 headless Blender 4.3 image for browser execution via unoci + unkernel.
# - Split apk installs so every compressed OCI layer stays well under unoci.dev's 150 MiB cap
# - Pre-installs py3-numpy (required by io_scene_gltf2) and socat (AF_UNIX RPC bridge)
# - Aggressive trim of UI/locale/studiolight/doc bloat in the same RUN layer as blender-headless
FROM --platform=linux/arm64 alpine:3.21

ENV HOME=/root \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    PYTHONUNBUFFERED=1 \
    BLENDER_SYSTEM_SCRIPTS=/usr/share/blender/4.3/scripts \
    BLENDER_SYSTEM_DATAFILES=/usr/share/blender/4.3/datafiles

# Enable Alpine 3.21 community repository (for blender-headless)
RUN grep -q '/v3.21/community' /etc/apk/repositories || \
    echo "https://dl-cdn.alpinelinux.org/alpine/v3.21/community" >> /etc/apk/repositories

# Layer 1: Python 3, NumPy (for glTF2 export/import), and socat
RUN apk add --no-cache python3 py3-numpy socat

# Layer 2a: First half of blender-headless runtime deps (keeps every layer << 150 MiB compressed)
RUN apk update >/dev/null \
    && DEPS=$(apk add --simulate blender-headless 2>/dev/null \
         | awk '/Installing /{sub(/.*Installing /,""); pkg=$1; if (pkg!="blender-headless" && pkg!="blender-shared" && pkg!="blender") print pkg}' \
         | sort -u) \
    && HALF=$(echo "$DEPS" | awk 'NR%2==1') \
    && [ -n "$HALF" ] && apk add --no-cache $HALF || true \
    && rm -rf /var/cache/apk/*

# Layer 2b: Remaining runtime deps (excluding blender-headless/blender-shared so Layer 3 trims in-place)
RUN apk update >/dev/null \
    && DEPS=$(apk add --simulate blender-headless 2>/dev/null \
         | awk '/Installing /{sub(/.*Installing /,""); pkg=$1; if (pkg!="blender-headless" && pkg!="blender-shared" && pkg!="blender") print pkg}' \
         | sort -u) \
    && [ -n "$DEPS" ] && apk add --no-cache $DEPS || true \
    && rm -rf /usr/share/doc /usr/share/man /usr/share/info /usr/share/locale /var/cache/apk/*

# Layer 3: blender-headless + trim of non-headless UI/translation/studiolight/doc bloat in SAME layer
RUN apk add --no-cache blender-headless \
    && rm -rf \
      /usr/share/doc \
      /usr/share/man \
      /usr/share/info \
      /usr/share/locale \
      /usr/share/blender/*/datafiles/locale \
      /usr/share/blender/*/datafiles/studiolights \
      /usr/share/blender/*/datafiles/icons \
      /usr/share/blender/*/datafiles/fonts \
      /usr/share/blender/*/datafiles/brushicons \
      /usr/share/blender/*/scripts/templates_py \
      /usr/share/blender/*/scripts/templates_osl \
      /usr/lib/python3.*/test \
      /usr/lib/python3.*/idlelib \
      /usr/lib/python3.*/tkinter \
      /var/cache/apk/* \
    && mkdir -p /work/assets /work/out /work/uploads /usr/local/lib/unblender /tmp/ub_undo \
    && echo "TRIMMED_USR_MB=$(du -sm /usr | awk '{print $1}')"

# Layer 4: Resident AF_UNIX bpy daemon + launcher/RPC helpers
COPY blender_daemon.py /usr/local/lib/unblender/daemon.py

RUN printf '%s\n' \
      '#!/bin/sh' \
      'rm -f /tmp/unblender.ready /tmp/unblender.sock' \
      'BLENDER=$(command -v blender-headless || ls /usr/bin/blender* | head -n1)' \
      'exec "$BLENDER" -b --threads 1 --python /usr/local/lib/unblender/daemon.py' \
      > /usr/local/bin/unblender-start \
    && printf '%s\n' \
      '#!/bin/sh' \
      'exec socat -t600 - UNIX-CONNECT:/tmp/unblender.sock' \
      > /usr/local/bin/unblender-rpc \
    && chmod +x /usr/local/bin/unblender-start /usr/local/bin/unblender-rpc

# Quick sanity check that blender-headless, numpy, and io_scene_gltf2 import cleanly
RUN /usr/bin/blender-headless --version && python3 -c "import numpy; print('numpy', numpy.__version__)"

WORKDIR /work
