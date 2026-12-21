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
