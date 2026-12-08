# Build context is tools/:  docker build -f tools/sensor/Dockerfile -t nyabase-sensor:dev tools
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY . .
# Static musl binary; only the sensor (the workspace's other crates are not compiled).
RUN cargo build --release --locked -p nyabase-sensor

FROM scratch
COPY --from=build /src/target/release/nyabase-sensor /nyabase-sensor
ENTRYPOINT ["/nyabase-sensor"]
