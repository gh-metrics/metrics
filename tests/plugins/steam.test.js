// Tests for steam plugin recency cutoff, playtime threshold, and template rendering
const ejs = require("ejs")
const path = require("path")
const fs = require("fs")

describe("Steam plugin unit & regression tests", () => {
  const now = Math.floor(Date.now() / 1000)
  const sevenMonthsAgo = now - 210 * 86400
  const twoDaysAgo = now - 2 * 86400

  const oldGame = {appid: 10, name: "Older Game", playtime_forever: 7980, rtime_last_played: sevenMonthsAgo}
  const newGame = {appid: 20, name: "Short Indie Game", playtime_forever: 30, rtime_last_played: twoDaysAgo}
  const recentEntry = {appid: 20, name: "Short Indie Game", playtime_forever: 30, playtime_2weeks: 30}
  async function runPlugin({days = 14, freeGames = true, recent = [recentEntry], sections = ["most-played", "recently-played"], owned = [oldGame, newGame]} = {}) {
    const steam = (await import("../../source/plugins/steam/index.mjs")).default
    const requests = []
    const imports = {
      metadata: {plugins: {steam: {
        enabled: () => true,
        inputs: () => ({
          user: "test-user", sections, "games.ignored": [], "games.limit": 10,
          "recent.games.limit": 10, "achievements.limit": 0, "playtime.threshold": 2,
          "recent.days": days, freegames: freeGames,
        }),
      }}},
      axios: {get: async url => {
        requests.push(url)
        if (url.includes("GetOwnedGames"))
          return {data: {response: {game_count: owned.length, games: owned}}}
        if (url.includes("GetRecentlyPlayedGames")) {
          if (recent === null) throw new Error("Recent endpoint unavailable")
          return {data: {response: {games: recent}}}
        }
        if (url.includes("GetSchemaForGame")) return {data: {game: {availableGameStats: {}}}}
        if (url.includes("appdetails")) return {data: {}}
        if (url.includes("GetPlayerAchievements")) return {data: {playerstats: {achievements: []}}}
        throw new Error("Unexpected request")
      }},
      imgb64: async () => "",
      format: {error: error => error},
    }
    const result = await steam({login: "test", q: {steam: true}, imports, data: {}, account: "user"}, {token: "test", enabled: true})
    return {result, requests}
  }

  test("recent endpoint is requested; cutoff and short playtime are enforced by the plugin", async () => {
    const {result, requests} = await runPlugin()
    expect(requests.some(url => url.includes("GetRecentlyPlayedGames"))).toBe(true)
    expect(requests.find(url => url.includes("GetOwnedGames"))).toContain("include_played_free_games=1")
    expect(result.games["recently-played"].map(game => game.id)).toEqual([20])
    expect(result.games["recently-played"][0].played).toBe(twoDaysAgo)
    expect(result.games["most-played"].map(game => game.id)).toEqual([10])
  })

  test("shorter cutoff filters even entries returned by the recent endpoint", async () => {
    const {result} = await runPlugin({days: 1})
    expect(result.games["recently-played"]).toEqual([])
  })

  test("disabled cutoff includes older owned games even when recent endpoint has results", async () => {
    const {result} = await runPlugin({days: 0})
    expect(result.games["recently-played"].map(game => game.id)).toEqual([20, 10])
  })

  test("longer cutoff combines owned history with recent games", async () => {
    const {result} = await runPlugin({days: 300})
    expect(result.games["recently-played"].map(game => game.id)).toEqual([20, 10])
  })

  test("recent-only games without timestamps appear at 14 days or more but not with a narrower cutoff", async () => {
    const recent = [{...recentEntry, appid: 30, name: "Recent-only game"}]
    for (const days of [14, 30, 0]) {
      const {result} = await runPlugin({days, recent})
      const game = result.games["recently-played"].find(({id}) => id === 30)
      expect(game).toMatchObject({played: 0, genres: [], description: ""})
    }
    const {result} = await runPlugin({days: 13, recent})
    expect(result.games["recently-played"]).toEqual([])
  })

  test("successful empty recent response is not mistaken for endpoint failure", async () => {
    const {result} = await runPlugin({recent: []})
    expect(result.games["recently-played"]).toEqual([])
  })

  test("failed recent endpoint falls back to owned timestamps", async () => {
    const {result} = await runPlugin({recent: null})
    expect(result.games["recently-played"].map(game => game.id)).toEqual([20])
  })

  test("disabling free games omits the owned-games query option", async () => {
    const {requests} = await runPlugin({freeGames: false, sections: ["most-played"]})
    expect(requests.find(url => url.includes("GetOwnedGames"))).not.toContain("include_played_free_games")
    expect(requests.some(url => url.includes("GetRecentlyPlayedGames"))).toBe(false)
  })

  test("shared Steam mock serves the recent endpoint", async () => {
    const mock = (await import("../mocks/api/axios/get/steam.mjs")).default
    const response = mock({faker: {}, login: "test", url: "https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v0001/?key=test&steamid=test"})
    expect(response.status).toBe(200)
    expect(response.data.response.games).toHaveLength(1)
  })

  test("template gracefully skips recently-played section when no games were played recently", async () => {
    const templatePath = path.resolve(__dirname, "../../source/templates/classic/partials/steam.ejs")
    const templateContent = fs.readFileSync(templatePath, "utf8")

    const mockData = {
      plugins: {
        steam: {
          sections: ["player", "most-played", "recently-played"],
          player: { name: "TestPlayer", level: 10, avatar: "", created: 1500000000 },
          games: {
            count: 10,
            playtime: 200,
            "most-played": [
              {
                name: "Older Game",
                icon: "",
                playtime: 133,
                played: sevenMonthsAgo,
                achievements: [],
                rate: { achieved: 8, total: 37 },
                genres: ["Action"],
                description: "Battle royale"
              }
            ],
            "recently-played": [] // No games played recently!
          }
        }
      },
      s: count => (count > 1 ? "s" : ""),
      f: num => `${num}`,
      config: { timezone: { name: "Europe/Prague" } }
    }

    mockData.f.date = () => "24 Feb 2026"

    const rendered = await ejs.render(templateContent, mockData)
    expect(rendered).toContain("Most played")
    expect(rendered).toContain("Older Game")
    // Recently played section should NOT be rendered when empty
    expect(rendered).not.toContain("Recently played")

    mockData.plugins.steam.games["recently-played"] = [{
      ...mockData.plugins.steam.games["most-played"][0],
      name: "Recent-only game",
      played: 0,
    }]
    const formatDate = jest.fn(() => "24 Feb 2026")
    mockData.f.date = formatDate
    const withRecent = await ejs.render(templateContent, mockData)
    expect(withRecent).toContain("Recent-only game")
    expect(formatDate).toHaveBeenCalledTimes(1)
    expect(formatDate).not.toHaveBeenCalledWith(0, expect.anything())
  })
})
