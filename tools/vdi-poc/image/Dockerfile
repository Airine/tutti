FROM kasmweb/ubuntu-noble-dind-rootless:1.17.0@sha256:7ae60c2e39f1b1970329cd9798a6ca3fe2cdcc3bfcff3cad5f0883618d8c0229

USER root
ENV HOME=/home/kasm-default-profile
ENV STARTUPDIR=/dockerstartup
WORKDIR $HOME

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      busybox-static \
      fcitx5 \
      fcitx5-chinese-addons \
      fcitx5-frontend-gtk3 \
      fonts-noto-cjk \
      im-config \
      language-pack-zh-hans \
      procps \
    && locale-gen zh_CN.UTF-8 \
    && rm -rf /var/lib/apt/lists/*

COPY Tutti.AppImage /tmp/Tutti.AppImage
RUN test "$(od -An -t x1 -N4 /tmp/Tutti.AppImage | tr -d ' ')" = "7f454c46" \
    && test "$(od -An -t u1 -j4 -N3 /tmp/Tutti.AppImage | xargs)" = "2 1 1" \
    && test "$(od -An -t u1 -j18 -N2 /tmp/Tutti.AppImage | xargs)" = "62 0" \
    && chmod 0755 /tmp/Tutti.AppImage \
    && mkdir -p /opt/tutti \
    && cd /opt/tutti \
    && /tmp/Tutti.AppImage --appimage-extract >/dev/null \
    && mv squashfs-root app \
    && rm /tmp/Tutti.AppImage \
    && test -x /opt/tutti/app/AppRun

COPY custom_startup.sh $STARTUPDIR/custom_startup.sh
COPY Tutti.desktop $HOME/Desktop/Tutti.desktop
COPY run-compose-probe.sh /opt/tutti-vdi/run-compose-probe.sh
COPY compose-probe/ /opt/tutti-vdi/compose-probe/
RUN cp /bin/busybox /opt/tutti-vdi/compose-probe/busybox \
    && chmod 0755 \
      $STARTUPDIR/custom_startup.sh \
      $HOME/Desktop/Tutti.desktop \
      /opt/tutti-vdi/run-compose-probe.sh \
      /opt/tutti-vdi/compose-probe/busybox \
    && chown -R 1000:0 $HOME \
    && $STARTUPDIR/set_user_permission.sh $HOME

ENV HOME=/home/kasm-user
ENV LANG=zh_CN.UTF-8
ENV LC_ALL=zh_CN.UTF-8
ENV GTK_IM_MODULE=fcitx
ENV QT_IM_MODULE=fcitx
ENV XMODIFIERS=@im=fcitx
WORKDIR $HOME

USER 1000
CMD ["--tail-log"]
