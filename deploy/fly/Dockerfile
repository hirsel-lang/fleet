FROM ubuntu:24.04 AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang gcc git libc6-dev lld && rm -rf /var/lib/apt/lists/*
COPY toolchain/ /opt/hirsel/
ENV PATH="/opt/hirsel:${PATH}" HIRSEL_JOBS=2
WORKDIR /srv/fleet
COPY source/hirsel.hcfg source/hirsel.lock ./
COPY source/harbour/ harbour/
COPY source/launcher/ launcher/
COPY source/sim/ sim/
RUN mkdir -p ocean-config ocean-volume/harbour-private web vm/dist
RUN mkdir -p bin && \
    hirsel build harbour/ocean --locked -o bin/ocean --set build.root_limit=1610612736
RUN hirsel build harbour/sfu --locked -o bin/sfu --dir ocean-config \
      --grant Clock --grant Tasks --grant Random --grant Stdout --grant Stderr \
      --grant 'Net=Connect 127.0.0.1/32 18005-18005;Listen 127.0.0.1/32 18005-18005;Listen 0.0.0.0/0 13478-13478;UdpBind 0.0.0.0/0 13478-13494;UdpBind 0.0.0.0/0 17810-17810;UdpSend 0.0.0.0/0 1-65535' \
      --set build.root_limit=1610612736
RUN hirsel sdk ts bin/ocean --output /srv/fleet/sdk/ocean
RUN hirsel build harbour --locked -o bin/harbour --dir web --dir vm/dist --dir ocean-volume/harbour-private \
      --grant Clock --grant Tasks --grant Random --grant Stdout --grant Stderr \
      --grant 'Net=Listen 127.0.0.1/32 8080-8080;Connect 127.0.0.1/32 18004-18005' \
      --set build.root_limit=536870912

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates nginx python3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home fleet
WORKDIR /srv/fleet
COPY --from=build /srv/fleet/bin/ bin/
COPY --from=build /srv/fleet/sdk/ web/net/sdk/
COPY source/web/ web/
COPY source/vm/dist/ vm/dist/
COPY source/deploy/fly/nginx.conf /etc/nginx/fleet.conf
COPY source/deploy/fly/start.py source/measure/install.py source/measure/measure.html source/measure/measure.js source/measure/report.py bin/
RUN mkdir -p ocean-config ocean-volume && chmod -R a+rX web vm/dist
ENTRYPOINT ["python3", "-E", "/srv/fleet/bin/start.py"]
