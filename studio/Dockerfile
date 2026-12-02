FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY web ./web
RUN CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags="-s -w" -o /studio .

FROM alpine:3.20
RUN adduser -D -u 1000 studio
COPY --from=build /studio /usr/local/bin/studio
USER studio
ENV STUDIO_DATA=/data STUDIO_ADDR=:8787
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["studio"]
