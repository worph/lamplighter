/** The calls GitHub and Gitea answer alike: Gitea's REST API follows GitHub's for these paths and fields. */
export abstract class RestForge {
  protected abstract req<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T>

  async whoami(): Promise<{ login: string; id: number }> {
    return this.req<{ login: string; id: number }>('/user')
  }

  async prState(owner: string, name: string, number: number): Promise<'open' | 'merged' | 'closed'> {
    const pr = await this.req<{ state: string; merged: boolean }>(`/repos/${owner}/${name}/pulls/${number}`)
    return pr.merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed'
  }
}
