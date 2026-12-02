FROM ubuntu:24.04 AS build
ARG UBUNTU_MIRROR=http://mirror.hetzner.com/ubuntu/packages
RUN sed -i -e "s|http://archive.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" \
      -e "s|http://security.ubuntu.com/ubuntu|$UBUNTU_MIRROR|g" /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang gcc git libc6-dev lld \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 999 fleet \
    && useradd --system --uid 999 --gid 999 --create-home --home-dir /var/lib/fleet fleet

# The build context supplies the release prefix for source/HIRSEL-PIN.
COPY toolchain/ /opt/hirsel/
ENV PATH="/opt/hirsel:${PATH}" HIRSEL_JOBS=2 HOME=/var/lib/fleet
WORKDIR /srv/fleet
COPY --chown=fleet:fleet source/ ./
RUN install -d -o fleet -g fleet bin
USER fleet
RUN hirsel build harbour/ocean --locked --release -o bin/ocean \
    && hirsel build harbour/sfu --locked --release -o bin/sfu \
    && hirsel build harbour --locked --release -o bin/harbour \
    && hirsel sdk ts bin/ocean --output /srv/fleet/web/net/sdk/ocean

RUN <<'BUILD'
set -eu
cp /opt/hirsel/libexec/hirsel/hirsel-launcher bin/hirsel-launcher
digest() {
    sha256sum "bin/$1" | cut -d ' ' -f 1
}
hirsel build launcher --locked --release --set build.root_limit=67108864 \
    --entry hirsel.ai/fleet/captain@1/fly/dns --grant Clock --grant Stdout --grant Stderr \
    --grant 'Net=Resolve fly-global-services' -o bin/fly-dns
cat > bin/fly-exec.hcfg <<POLICY
exec_v1.Policy(profiles: [
    ("ocean", Profile(image: "/srv/fleet/bin/ocean", sha256: "$(digest ocean)", argv0: "ocean",
        args: [[Lit("--listen"), Lit("127.0.0.1:18004"), Lit("--origin"), Lit("https://fleet.hirsel.ai")],
            [Lit("--hirsel-install")]], env: [], dirs: [("work", "/srv/fleet")])),
    ("sfu", Profile(image: "/srv/fleet/bin/sfu", sha256: "$(digest sfu)", argv0: "sfu",
        args: [[Lit("127.0.0.1:18005"), Any, Any, Lit("0.0.0.0"), Lit("17810"), Lit("13478"),
            Lit("--origin"), Lit("https://fleet.hirsel.ai")]], env: [], dirs: [("work", "/srv/fleet")])),
    ("resolver", Profile(image: "/srv/fleet/bin/hirsel-launcher", sha256: "$(digest hirsel-launcher)",
        argv0: "hirsel-launcher", args: [[Lit("launcher"), Lit("run"), Lit("bin/fly-dns")]],
        env: [], dirs: [("work", "/srv/fleet")])),
    ("launcher", Profile(image: "/srv/fleet/bin/hirsel-launcher", sha256: "$(digest hirsel-launcher)",
        argv0: "hirsel-launcher",
        args: [[Lit("launcher"), Lit("run"), Lit("bin/harbour"), Lit("--"), Lit("8081"),
            Lit("127.0.0.1:18004"), Lit("127.0.0.1:18005"), Lit("--origin"), Lit("https://fleet.hirsel.ai"),
            Lit("--public")]],
        env: [("BOAT_CLIENT_ID", Caller), ("BOAT_CLIENT_SECRET", Caller)], dirs: [("work", "/srv/fleet")])),
])
POLICY
hirsel build launcher --locked --release --set build.root_limit=67108864 --entry hirsel.ai/fleet/captain@1/fly/main \
    --dir . --grant 'ReadOnlyDir=/proc' --grant Clock --grant Process --grant Tasks --grant Random \
    --grant Stdout --grant Stderr --grant 'Exec=bin/fly-exec.hcfg ocean,sfu,launcher,resolver' \
    --grant 'Env=PUBLIC_HOST,PUBLIC_IPV4,BOAT_CLIENT_ID,BOAT_CLIENT_SECRET' \
    --grant 'Net=Connect 127.0.0.1/32 18004-18004' -o bin/start
BUILD

FROM ubuntu:24.04
# Fleet's Fly volume is provisioned for this UID and GID.
RUN groupadd --system --gid 999 fleet \
    && useradd --system --uid 999 --gid 999 --create-home --home-dir /var/lib/fleet fleet
WORKDIR /srv/fleet
# Copy the CA bundle built by ca-certificates. Its packaging tools stay in the build stage.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /srv/fleet/bin/ocean /srv/fleet/bin/sfu /srv/fleet/bin/harbour \
    /srv/fleet/bin/start /srv/fleet/bin/fly-dns /srv/fleet/bin/hirsel-launcher /srv/fleet/bin/fly-exec.hcfg bin/
COPY --from=build /srv/fleet/web/ web/
RUN install -d -m 700 -o fleet -g fleet ocean-config ocean-volume \
    && mkdir -p .local/captain \
    && ln -s ../../ocean-volume .local/captain/ocean-volume
USER fleet
ENTRYPOINT ["/srv/fleet/bin/start", "--hirsel-exec=bin/fly-exec.hcfg ocean,sfu,launcher,resolver"]
