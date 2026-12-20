import { defineRouteConfig } from "@medusajs/admin-sdk";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Badge,
  Button,
  Container,
  Heading,
  StatusBadge,
  Table,
  Tabs,
  Text,
  toast,
} from "@medusajs/ui";
import { ArrowPathMini } from "@medusajs/icons";

import { sdk } from "../../../lib/client";
import { formatDateTime, StatCard } from "../../../components/quickbooks-ui";

type ReviewTab = "for_review" | "categorized" | "excluded";

type ReviewTransaction = {
  id: string;
  kind: string;
  status: string;
  medusa_id: string | null;
  quickbooks_id: string | null;
  doc_number: string | null;
  error: string | null;
  attempts: number;
  updated_at: string | null;
  can_confirm: boolean;
  can_exclude: boolean;
  can_retry: boolean;
};

type ReviewResponse = {
  tab: ReviewTab;
  transactions: ReviewTransaction[];
  count: number;
  limit: number;
  offset: number;
  counts: {
    for_review: number;
    categorized: number;
    excluded: number;
  };
};

const statusColor = (status: string) => {
  if (status === "posted") return "green" as const;
  if (status === "ready_to_confirm") return "blue" as const;
  if (status === "needs_mapping") return "orange" as const;
  if (status === "error") return "red" as const;
  if (status === "excluded") return "grey" as const;
  return "grey" as const;
};

const kindLabel = (kind: string) => {
  if (kind === "order_sync") return "Sale";
  if (kind === "refund") return "Refund";
  if (kind === "deposit") return "Deposit";
  if (kind === "product_sync") return "Product";
  if (kind === "customer_sync") return "Customer";
  return kind;
};

const QuickbooksReviewPage = () => {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<ReviewTab>("for_review");

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["quickbooks-review", tab],
    queryFn: () =>
      sdk.client.fetch<ReviewResponse>("/admin/quickbooks/review", {
        query: { tab, limit: 50, offset: 0 },
      }),
  });

  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["quickbooks-review"] });

  const confirmMutation = useMutation({
    mutationFn: (id: string) =>
      sdk.client.fetch<{ skipped?: boolean; reason?: string }>(
        `/admin/quickbooks/review/${id}/confirm`,
        { method: "POST" },
      ),
    onSuccess: (result) => {
      invalidate();
      if (result.skipped) {
        toast.warning(result.reason || "Confirm did not post");
        return;
      }
      toast.success("Posted to QuickBooks");
    },
    onError: (e: Error) => toast.error(e.message || "Unable to confirm"),
  });

  const excludeMutation = useMutation({
    mutationFn: (id: string) =>
      sdk.client.fetch(`/admin/quickbooks/review/${id}/exclude`, {
        method: "POST",
      }),
    onSuccess: () => {
      invalidate();
      toast.success("Excluded — books untouched");
    },
    onError: (e: Error) => toast.error(e.message || "Unable to exclude"),
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) =>
      sdk.client.fetch(`/admin/quickbooks/review/${id}/retry`, {
        method: "POST",
      }),
    onSuccess: () => {
      invalidate();
      toast.success("Queued for retry");
    },
    onError: (e: Error) => toast.error(e.message || "Unable to retry"),
  });

  const retryAllMutation = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{ retried?: number }>("/admin/quickbooks/review", {
        method: "POST",
        body: { action: "retry_failed" },
      }),
    onSuccess: (result) => {
      invalidate();
      toast.success(`Retried ${result.retried || 0} failed transaction(s)`);
    },
    onError: (e: Error) => toast.error(e.message || "Unable to retry failed"),
  });

  const rows = data?.transactions || [];
  const counts = data?.counts || {
    for_review: 0,
    categorized: 0,
    excluded: 0,
  };

  const pendingActionId = useMemo(() => {
    if (confirmMutation.isPending) return confirmMutation.variables || null;
    if (excludeMutation.isPending) return excludeMutation.variables || null;
    if (retryMutation.isPending) return retryMutation.variables || null;
    return null;
  }, [
    confirmMutation.isPending,
    confirmMutation.variables,
    excludeMutation.isPending,
    excludeMutation.variables,
    retryMutation.isPending,
    retryMutation.variables,
  ]);

  return (
    <div className="flex flex-col gap-y-4">
      <Container className="p-0 overflow-hidden">
        <div className="flex flex-col gap-y-4 px-6 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-col gap-y-1">
              <Heading level="h1">QuickBooks Review</Heading>
              <Text size="small" leading="compact" className="text-ui-fg-subtle">
                For review, categorized, and excluded sync transactions. Confirm
                posts to QuickBooks; exclude leaves the books untouched.
              </Text>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                size="small"
                variant="secondary"
                onClick={() => invalidate()}
              >
                <ArrowPathMini />
                Refresh
              </Button>
              <Button
                size="small"
                variant="secondary"
                onClick={() => retryAllMutation.mutate()}
                isLoading={retryAllMutation.isPending}
              >
                Retry all failed
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatCard label="For review" value={counts.for_review} />
            <StatCard label="Categorized" value={counts.categorized} />
            <StatCard label="Excluded" value={counts.excluded} />
          </div>
        </div>
      </Container>

      <Container className="p-0 overflow-hidden">
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as ReviewTab)}
        >
          <div className="border-b border-ui-border-base px-6 pt-2">
            <Tabs.List>
              <Tabs.Trigger value="for_review">
                For review
                <Badge size="2xsmall" className="ml-2">
                  {counts.for_review}
                </Badge>
              </Tabs.Trigger>
              <Tabs.Trigger value="categorized">
                Categorized
                <Badge size="2xsmall" className="ml-2">
                  {counts.categorized}
                </Badge>
              </Tabs.Trigger>
              <Tabs.Trigger value="excluded">
                Excluded
                <Badge size="2xsmall" className="ml-2">
                  {counts.excluded}
                </Badge>
              </Tabs.Trigger>
            </Tabs.List>
          </div>

          <div className="px-6 py-4">
            {isError ? (
              <Alert variant="error">
                {error instanceof Error
                  ? error.message
                  : "Unable to load review queue."}
              </Alert>
            ) : null}

            {isLoading ? (
              <Text size="small" className="text-ui-fg-subtle">
                Loading…
              </Text>
            ) : !rows.length ? (
              <Text size="small" className="text-ui-fg-subtle">
                No transactions in this tab.
              </Text>
            ) : (
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.HeaderCell>Kind</Table.HeaderCell>
                    <Table.HeaderCell>Medusa</Table.HeaderCell>
                    <Table.HeaderCell>Status</Table.HeaderCell>
                    <Table.HeaderCell>Doc / QB</Table.HeaderCell>
                    <Table.HeaderCell>Error</Table.HeaderCell>
                    <Table.HeaderCell>Updated</Table.HeaderCell>
                    <Table.HeaderCell className="text-right">
                      Actions
                    </Table.HeaderCell>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {rows.map((row) => (
                    <Table.Row key={row.id}>
                      <Table.Cell>
                        <Text size="small" weight="plus">
                          {kindLabel(row.kind)}
                        </Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Text size="small" className="font-mono">
                          {row.medusa_id || "—"}
                        </Text>
                      </Table.Cell>
                      <Table.Cell>
                        <StatusBadge color={statusColor(row.status)}>
                          {row.status}
                        </StatusBadge>
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex flex-col gap-0.5">
                          <Text size="small">{row.doc_number || "—"}</Text>
                          <Text
                            size="xsmall"
                            className="font-mono text-ui-fg-subtle"
                          >
                            {row.quickbooks_id || ""}
                          </Text>
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <Text
                          size="small"
                          className="max-w-xs whitespace-normal text-ui-fg-subtle"
                        >
                          {row.error || "—"}
                        </Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Text size="small" className="text-ui-fg-subtle">
                          {formatDateTime(row.updated_at)}
                        </Text>
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <div className="flex flex-wrap justify-end gap-2">
                          {row.can_confirm ? (
                            <Button
                              size="small"
                              variant="primary"
                              isLoading={pendingActionId === row.id}
                              onClick={() => confirmMutation.mutate(row.id)}
                            >
                              Confirm
                            </Button>
                          ) : null}
                          {row.can_retry ? (
                            <Button
                              size="small"
                              variant="secondary"
                              isLoading={pendingActionId === row.id}
                              onClick={() => retryMutation.mutate(row.id)}
                            >
                              Retry
                            </Button>
                          ) : null}
                          {row.can_exclude ? (
                            <Button
                              size="small"
                              variant="danger"
                              isLoading={pendingActionId === row.id}
                              onClick={() => excludeMutation.mutate(row.id)}
                            >
                              Exclude
                            </Button>
                          ) : null}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            )}
          </div>
        </Tabs>
      </Container>
    </div>
  );
};

export const config = defineRouteConfig({
  label: "Review",
  rank: 2,
});

export const handle = {
  breadcrumb: () => "Review",
};

export default QuickbooksReviewPage;
