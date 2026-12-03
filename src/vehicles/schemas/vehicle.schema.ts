import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type VehicleDocument = Vehicle & Document;

@Schema({ timestamps: true })
export class Vehicle {
  @Prop({ required: true, unique: true })
  vehicleId: string;

  @Prop({ required: true })
  fleetName: string;

  @Prop({ default: 'active' })
  status: string;

  // Vehicles on contracts where a late reaction carries penalties (e.g.
  // cold-chain pharma). They bypass the once-a-day cap on low-battery alerts.
  // There's no account/contract model yet, so ops set this per vehicle.
  @Prop({ default: false })
  priority: boolean;
}

export const VehicleSchema = SchemaFactory.createForClass(Vehicle);
