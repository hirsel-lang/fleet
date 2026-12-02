FROM ubuntu:24.04 AS build
ARG UBUNTU_MIRROR=http://mirror.hetzner.com/ubuntu/packages
RUN sed -i -e "s|http://archive.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" \
      -e "s|http://security.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang gcc git libc6-dev lld \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /var/lib/fleet fleet

# The build context supplies the release prefix for source/HIRSEL-PIN.
COPY toolchain/ /opt/hirsel/
ENV PATH="/opt/hirsel:${PATH}" HIRSEL_JOBS=2 HOME=/var/lib/fleet
WORKDIR /srv/fleet
COPY source/hirsel.hcfg source/hirsel.lock ./
COPY source/harbour/*.hirsel source/harbour/hirsel.hcfg harbour/
COPY source/harbour/boat_api/ harbour/boat_api/
COPY source/harbour/media/ harbour/media/
COPY source/harbour/ocean/ harbour/ocean/
COPY source/harbour/sfu/ harbour/sfu/
COPY source/harbour/trial/main.hirsel source/harbour/trial/hirsel.hcfg harbour/trial/
COPY source/harbour/trial/boat_ui/main.hirsel source/harbour/trial/boat_ui/hirsel.hcfg harbour/trial/boat_ui/
COPY source/harbour/trial/load/main.hirsel source/harbour/trial/load/hirsel.hcfg harbour/trial/load/
COPY source/guest/ guest/
COPY source/launcher/ launcher/
COPY source/sim/ sim/
COPY source/web/ web/
RUN mkdir bin && chown -R fleet:fleet /srv/fleet
USER fleet
# Each Place's grants come from its package's Program grants, resolved from /srv/fleet at startup.
# Release builds (LLVM, optimised). Each package's hirsel.hcfg states its build.root_limit.
RUN hirsel build harbour/ocean --locked --release -o bin/ocean \
    && hirsel build harbour/sfu --locked --release -o bin/sfu \
    && hirsel build harbour --locked --release -o bin/harbour \
    && hirsel sdk ts bin/ocean --output /srv/fleet/web/net/sdk/ocean

FROM ubuntu:24.04
ARG UBUNTU_MIRROR=http://mirror.hetzner.com/ubuntu/packages
RUN sed -i -e "s|http://archive.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" \
      -e "s|http://security.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates nginx openssl python3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /var/lib/fleet fleet

# The gateway resolves boat.dev, so it starts under the CLI's launcher, which hosts the
# DNS broker its Resolve grant needs. The runtime keeps only that one CLI binary.
COPY --from=build /opt/hirsel/hirsel /opt/hirsel/hirsel
WORKDIR /srv/fleet
COPY source/HIRSEL-PIN ./
COPY --from=build /srv/fleet/bin/ bin/
COPY --from=build /srv/fleet/web/ web/
COPY source/deploy/fly/nginx.conf /etc/nginx/fleet.conf
COPY source/deploy/fly/start.py source/measure/install.py source/measure/measure.html source/measure/measure.js bin/
RUN mkdir -p ocean-config ocean-volume/harbour-private .local/captain \
    && ln -s /srv/fleet/ocean-volume .local/captain/ocean-volume \
    && chmod -R a+rX web \
    && chown -R fleet:fleet /srv/fleet
ENTRYPOINT ["python3", "-E", "/srv/fleet/bin/start.py"]
