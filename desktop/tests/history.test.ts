import { test } from "node:test";
import assert from "node:assert/strict";
import { empty, forgetHistory } from "../src/model";

const fixture = () => {
  const state: any = empty();
  const ep = (id: string, series: string) => ({
    id,
    sourceID: "S",
    providerID: id,
    title: id,
    kind: "episode",
    seriesID: series,
  });
  state.media = [
    {
      id: "show",
      sourceID: "S",
      providerID: "show-1",
      title: "Show",
      kind: "series",
    },
    ep("e1", "show-1"),
    ep("e2", "show-1"),
    ep("x1", "other"),
    {
      id: "film",
      sourceID: "S",
      providerID: "film",
      title: "Film",
      kind: "movie",
    },
    {
      id: "cloud:abc",
      sourceID: "S",
      providerID: "h",
      title: "Synced",
      kind: "movie",
    },
    {
      id: "cloud:kept",
      sourceID: "S",
      providerID: "k",
      title: "Saved",
      kind: "movie",
    },
  ];
  for (const id of ["e1", "e2", "x1", "film", "cloud:abc", "cloud:kept"])
    state.progress[id] = { seconds: 10, duration: 100 };
  state.favorites = ["cloud:kept"];
  state.followedSeries = { "S:show-1": ["e1"], "S:other": ["x1"] };
  state.newEpisodeIDs = ["e3"];
  return state;
};

test("removing an episode forgets its whole series and nothing else", () => {
  const state = fixture();
  const gone = forgetHistory(state, state.media[1]);
  assert.deepEqual(gone.map((m) => m.id).sort(), ["e1", "e2"]);
  assert.deepEqual(Object.keys(state.progress).sort(), [
    "cloud:abc",
    "cloud:kept",
    "film",
    "x1",
  ]);
  assert.equal(state.followedSeries["S:show-1"], undefined);
  assert.ok(state.followedSeries["S:other"]);
});

test("a series card and a film each remove their own history", () => {
  const state = fixture();
  forgetHistory(state, state.media[0]);
  assert.equal(state.progress.e1, undefined);
  forgetHistory(state, state.media[4]);
  assert.equal(state.progress.film, undefined);
  assert.ok(state.progress.x1);
});

test("clearing everything drops synced placeholders unless they are on the watchlist", () => {
  const state = fixture();
  const gone = forgetHistory(state);
  assert.equal(gone.length, 6);
  assert.deepEqual(state.progress, {});
  assert.deepEqual(state.newEpisodeIDs, []);
  assert.deepEqual(state.followedSeries, {});
  assert.ok(!state.media.some((m: any) => m.id === "cloud:abc"));
  assert.ok(state.media.some((m: any) => m.id === "cloud:kept"));
});

test("a synced episode becomes the real one under a re-added source and keeps its position", async () => {
  const { restoreSynced, cloudMedia } = await import("../src/model");
  const state: any = empty();
  const ep = (id: string, sourceID: string) => ({
    id,
    sourceID,
    providerID: "aot-3-9",
    title: "Ruler of the Walls",
    kind: "episode",
    seriesID: "attack-on-titan",
    season: 3,
    episode: 9,
  });
  const placeholder = cloudMedia(ep("old", "OLD") as any);
  state.media = [ep("new", "NEW"), placeholder];
  state.progress[placeholder.id] = {
    seconds: 1150,
    duration: 2580,
    playedAt: 2,
  };
  state.favorites = [placeholder.id];
  assert.equal(restoreSynced(state), 1);
  assert.deepEqual(
    state.media.map((m: any) => m.id),
    ["new"],
  );
  assert.equal(state.progress.new.seconds, 1150);
  assert.deepEqual(state.favorites, ["new"]);
});
