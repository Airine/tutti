#!/bin/sh
set -eu

node_name=${1:?usage: check-node-schedulability.sh NODE_NAME}

node_jsonpath() {
  kubectl get node "$node_name" -o "jsonpath=$1"
}

append_reason() {
  if [ -n "$reasons" ]; then
    reasons="$reasons; $1"
  else
    reasons=$1
  fi
}

ready=$(node_jsonpath '{.status.conditions[?(@.type=="Ready")].status}')
unschedulable=$(node_jsonpath '{.spec.unschedulable}')
reasons=

if [ "$ready" != "True" ]; then
  append_reason "Ready=${ready:-missing}"
fi

if [ "$unschedulable" = "true" ]; then
  append_reason 'spec.unschedulable=true'
fi

for condition in DiskPressure MemoryPressure PIDPressure
do
  status=$(node_jsonpath "{.status.conditions[?(@.type==\"$condition\")].status}")
  if [ "$status" = "True" ]; then
    append_reason "$condition=True"
  fi
done

blocking_taints=$(
  node_jsonpath '{range .spec.taints[*]}{.key}={.value}:{.effect}{"\n"}{end}' |
    awk -F: '$NF == "NoSchedule" || $NF == "NoExecute" { print }'
)
if [ -n "$blocking_taints" ]; then
  taint_summary=$(printf '%s\n' "$blocking_taints" | paste -sd, -)
  append_reason "blocking taints=$taint_summary"
fi

if [ -n "$reasons" ]; then
  printf 'refusing to deploy: Kubernetes node %s is not schedulable (%s)\n' \
    "$node_name" "$reasons" >&2
  printf '%s\n' \
    'resolve node capacity/state instead of adding a toleration for the reference workload' >&2
  exit 1
fi

printf 'Kubernetes node %s passed the schedulability preflight.\n' "$node_name"
