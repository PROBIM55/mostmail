import { QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { queryClient } from "./client";
import { refreshChangedThread } from "./events";

it("reloads a visible body when the first fetch raced a mail update", async () => {
  const queryKey = ["message-body", 42, 43];
  const responses: ((value: string) => void)[] = [];
  const queryFn = vi.fn(() => new Promise<string>((resolve) => responses.push(resolve)));
  const observer = new QueryObserver(queryClient, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    const refresh = refreshChangedThread(42);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    responses[0]("older body");
    responses[1]("current body");
    await refresh;
    expect(queryClient.getQueryData(queryKey)).toBe("current body");
  } finally {
    unsubscribe();
    queryClient.removeQueries({ queryKey });
  }
});
