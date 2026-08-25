FROM scratch

COPY busybox /busybox
COPY health.txt /www/health.txt

USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/busybox", "httpd", "-f", "-p", "8080", "-h", "/www"]
