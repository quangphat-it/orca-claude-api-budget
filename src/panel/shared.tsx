import { Callout, Skeleton, Stack, Text } from 'orca'

export const TRACKED_ONLY = 'tracked Claude models only'

export function ErrorCallout(props: { title: string; message: string }) {
  return (
    <Callout tone="danger" title={props.title}>
      <Text>{props.message}</Text>
    </Callout>
  )
}

export function LoadingPlaceholder() {
  return (
    <Stack gap="sm">
      <Skeleton shape="block" label="Loading dashboard" />
      <Skeleton shape="text" lines={4} />
    </Stack>
  )
}

// Components panels do not need a browser or Node encoding API to check the bridge limit.
export function exceedsBytes(text: string, limit: number): boolean {
  if (text.length > limit) return true
  if (text.length * 3 <= limit) return false
  let bytes = 0
  for (const character of text) {
    const code = character.codePointAt(0)!
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (bytes > limit) return true
  }
  return false
}
