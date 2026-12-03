import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type AlertDocument = Alert & Document;

@Schema({ timestamps: true })
export class Alert {
  @Prop({ required: true, index: true })
  vehicleId: string;

  @Prop({ required: true })
  type: string;

  @Prop({ required: true })
  message: string;

  @Prop({ type: Date, default: null })
  resolvedAt: Date | null;

  // Only set on low-battery alerts: 'warning' | 'critical'.
  @Prop({ required: false })
  severity?: string;

  // Only set on low-battery alerts: the battery % that triggered it.
  @Prop({ required: false })
  batteryLevel?: number;
}

export const AlertSchema = SchemaFactory.createForClass(Alert);
