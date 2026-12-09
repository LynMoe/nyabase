import { Trash2 } from 'lucide-react';
import type { InspectionSensorDto } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { SENSOR_STATE_LABEL, SENSOR_STATE_VARIANT } from '../../lib/inspection.js';
import { relativeTime } from '../../lib/utils.js';

/** Sensors with their state and relative report time; `onRevoke` adds the admin-only revoke button. */
export function SensorsTable({
  sensors,
  onRevoke,
  full = false,
}: {
  sensors: readonly InspectionSensorDto[];
  onRevoke?: (sensor: InspectionSensorDto) => void;
  /** The 传感器 page also shows the version and enrolment time. */
  full?: boolean;
}) {
  return (
    <Table className="min-w-[720px]">
      <TableHeader>
        <TableRow>
          <TableHead>服务器</TableHead>
          <TableHead>主机名</TableHead>
          {full ? <TableHead>版本</TableHead> : null}
          <TableHead>状态</TableHead>
          <TableHead>最近上报</TableHead>
          <TableHead>最近快照</TableHead>
          {full ? <TableHead>接入时间</TableHead> : null}
          <TableHead className="text-right">丢弃</TableHead>
          {onRevoke ? <TableHead className="w-12"><span className="sr-only">操作</span></TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {sensors.length === 0 ? (
          <TableRow>
            <TableCell colSpan={full ? 9 : 6} className="py-8 text-center text-muted-foreground">还没有传感器</TableCell>
          </TableRow>
        ) : sensors.map((sensor) => (
          <TableRow key={sensor.id} data-testid="sensor-row">
            <TableCell>{sensor.serverName ?? <span className="text-muted-foreground">服务器已删除</span>}</TableCell>
            <TableCell className="font-mono text-xs">{sensor.hostname}</TableCell>
            {full ? <TableCell className="font-mono text-xs">{sensor.sensorVersion}</TableCell> : null}
            <TableCell>
              <Badge variant={SENSOR_STATE_VARIANT[sensor.state]}>{SENSOR_STATE_LABEL[sensor.state]}</Badge>
            </TableCell>
            <TableCell>{sensor.lastReportAt ? relativeTime(sensor.lastReportAt) : '—'}</TableCell>
            <TableCell>{sensor.lastSnapshotAt ? relativeTime(sensor.lastSnapshotAt) : '—'}</TableCell>
            {full ? <TableCell>{new Date(sensor.enrolledAt).toLocaleString('zh-CN')}</TableCell> : null}
            <TableCell className="text-right tabular-nums">{sensor.dropped}</TableCell>
            {onRevoke ? (
              <TableCell>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`撤销传感器 ${sensor.hostname}`}
                  onClick={() => onRevoke(sensor)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
