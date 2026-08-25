#!/bin/sh
set -eu

namespace="${TUTTI_SANDBOX_NAMESPACE:-tutti-sandbox-v1}"
backup_id=$(date -u +%Y%m%dT%H%M%SZ)
job_name=control-plane-state-reset
scaled_down=false

restore_control_plane() {
  if [ "$scaled_down" = true ]; then
    kubectl --namespace "$namespace" scale deployment/control-plane \
      --replicas=1 >/dev/null 2>&1 || true
  fi
}
trap restore_control_plane EXIT INT TERM

kubectl --namespace "$namespace" scale deployment/control-plane --replicas=0
scaled_down=true
kubectl --namespace "$namespace" wait --for=delete pod \
  --selector=app.kubernetes.io/name=control-plane --timeout=2m || true
kubectl --namespace "$namespace" delete job "$job_name" \
  --ignore-not-found --wait=true

cat <<EOF | kubectl apply -f -
apiVersion: batch/v1
kind: Job
metadata:
  name: $job_name
  namespace: $namespace
  labels:
    app.kubernetes.io/name: control-plane-state-reset
    app.kubernetes.io/part-of: tutti-sandbox-v1
spec:
  backoffLimit: 0
  template:
    metadata:
      labels:
        app.kubernetes.io/name: control-plane-state-reset
        app.kubernetes.io/part-of: tutti-sandbox-v1
    spec:
      automountServiceAccountToken: false
      restartPolicy: Never
      containers:
        - name: reset
          image: tutti-sim-control-plane:orb-v1
          imagePullPolicy: Never
          command: ["/bin/sh", "-ec"]
          args:
            - |
              destination="/data/backups/\$BACKUP_ID"
              mkdir -p "\$destination"
              for path in /data/control-plane.sqlite /data/control-plane.sqlite-shm /data/control-plane.sqlite-wal; do
                if [ -e "\$path" ]; then
                  mv "\$path" "\$destination/"
                fi
              done
          env:
            - name: BACKUP_ID
              value: "$backup_id"
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
            seccompProfile:
              type: RuntimeDefault
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: control-plane-data
EOF

kubectl --namespace "$namespace" wait --for=condition=Complete \
  "job/$job_name" --timeout=2m
kubectl --namespace "$namespace" delete job "$job_name" --wait=true
kubectl --namespace "$namespace" scale deployment/control-plane --replicas=1
kubectl --namespace "$namespace" rollout status deployment/control-plane \
  --timeout=2m
scaled_down=false
printf 'control-plane fixture state reset; previous files backed up as %s\n' \
  "$backup_id"

